const { test, describe } = require("node:test");
const assert = require("node:assert");

const {
  DNS_SERVERS_ENV,
  parseDnsServers,
  configuredDnsServers,
  createLookup,
  mongoSocketOptions,
  resetMongoDns,
} = require("./mongoDnsLookup");
const { isRetryableAtlasError } = require("./database.manager");

/**
 * Guards the optional database resolver.
 *
 * Nothing here queries a real DNS server: `createLookup` takes the resolver, so
 * every case below hands it a fake one and checks what the lookup does with the
 * answer. The point being protected is that the operating system's resolver
 * stays in charge unless `MONGODB_DNS_SERVERS` says otherwise, and that when it
 * does say otherwise a failed query still looks like the ENOTFOUND the driver
 * and the startup retry already know how to read.
 */

/** A resolver that answers from fixed tables, recording what it was asked. */
const fakeResolver = ({ v4 = {}, v6 = {} } = {}) => {
  const asked = [];
  const answer = (table, hostname, kind) => {
    asked.push(`${kind} ${hostname}`);
    const value = table[hostname];
    if (value instanceof Error) return Promise.reject(value);
    return Promise.resolve(value || []);
  };
  return {
    asked,
    resolve4: (hostname) => answer(v4, hostname, "A"),
    resolve6: (hostname) => answer(v6, hostname, "AAAA"),
  };
};

/** Calls a lookup and resolves with `{err, address, family, all}`. */
const ask = (lookup, hostname, options) =>
  new Promise((resolve) => {
    const done = (err, a, b) => {
      if (Array.isArray(a)) resolve({ err, all: a });
      else resolve({ err, address: a, family: b });
    };
    if (options === undefined) lookup(hostname, done);
    else lookup(hostname, options, done);
  });

/** Runs `fn` with `MONGODB_DNS_SERVERS` overridden, then restores it. */
const withServers = async (value, fn) => {
  const saved = process.env[DNS_SERVERS_ENV];
  if (value === undefined) delete process.env[DNS_SERVERS_ENV];
  else process.env[DNS_SERVERS_ENV] = value;
  resetMongoDns();
  try {
    await fn();
  } finally {
    if (saved === undefined) delete process.env[DNS_SERVERS_ENV];
    else process.env[DNS_SERVERS_ENV] = saved;
    resetMongoDns();
  }
};

const HOST = "ac-g9zvqie-shard-00-01.znydqpd.mongodb.net";

describe("reading the configured resolvers", () => {
  test("a comma-separated list becomes a list of servers", () => {
    assert.deepEqual(parseDnsServers("1.1.1.1,8.8.8.8"), ["1.1.1.1", "8.8.8.8"]);
  });

  test("spaces and semicolons separate too, and blanks are dropped", () => {
    assert.deepEqual(parseDnsServers(" 1.1.1.1 ; 8.8.8.8 , "), [
      "1.1.1.1",
      "8.8.8.8",
    ]);
  });

  test("nothing configured is an empty list, not a guess", () => {
    assert.deepEqual(parseDnsServers(""), []);
    assert.deepEqual(parseDnsServers(undefined), []);
    assert.deepEqual(parseDnsServers(null), []);
  });

  test("the environment is read through the same parser", async () => {
    await withServers("9.9.9.9", () => {
      assert.deepEqual(configuredDnsServers(), ["9.9.9.9"]);
    });
  });
});

describe("the socket options the connections are opened with", () => {
  test("unset leaves the connection exactly as it was", async () => {
    await withServers(undefined, () => {
      assert.deepEqual(mongoSocketOptions(), {});
    });
  });

  test("an empty value is the same as unset", async () => {
    await withServers("   ", () => {
      assert.deepEqual(mongoSocketOptions(), {});
    });
  });

  test("configured servers add a lookup and pin the connection to IPv4", async () => {
    await withServers("1.1.1.1,8.8.8.8", () => {
      const options = mongoSocketOptions();
      assert.equal(options.family, 4);
      assert.equal(typeof options.lookup, "function");
    });
  });

  test("the resolver is built once and reused", async () => {
    await withServers("1.1.1.1", () => {
      assert.equal(mongoSocketOptions().lookup, mongoSocketOptions().lookup);
    });
  });

  test("a list the resolver refuses is ignored, not fatal", async () => {
    await withServers("not-an-address", () => {
      assert.deepEqual(mongoSocketOptions(), {});
    });
  });
});

describe("resolving a hostname", () => {
  test("an A record is returned as the address", async () => {
    const resolver = fakeResolver({ v4: { [HOST]: ["159.41.89.122"] } });
    const got = await ask(createLookup(resolver), HOST);
    assert.equal(got.err, null);
    assert.equal(got.address, "159.41.89.122");
    assert.equal(got.family, 4);
  });

  test("`all` asks for every address, in the shape net.connect expects", async () => {
    const resolver = fakeResolver({ v4: { [HOST]: ["10.0.0.1", "10.0.0.2"] } });
    const got = await ask(createLookup(resolver), HOST, { all: true });
    assert.equal(got.err, null);
    assert.deepEqual(got.all, [
      { address: "10.0.0.1", family: 4 },
      { address: "10.0.0.2", family: 4 },
    ]);
  });

  test("A is asked for first, and AAAA is not asked for at all when it answers", async () => {
    const resolver = fakeResolver({ v4: { [HOST]: ["159.41.89.122"] } });
    await ask(createLookup(resolver), HOST);
    assert.deepEqual(resolver.asked, [`A ${HOST}`]);
  });

  test("no A record falls back to AAAA", async () => {
    const resolver = fakeResolver({ v6: { [HOST]: ["2600::1"] } });
    const got = await ask(createLookup(resolver), HOST);
    assert.equal(got.address, "2600::1");
    assert.equal(got.family, 6);
  });

  test("family 4 does not fall back, so a stalling AAAA lookup is never made", async () => {
    const resolver = fakeResolver({ v6: { [HOST]: ["2600::1"] } });
    const got = await ask(createLookup(resolver), HOST, { family: 4 });
    assert.equal(got.err.code, "ENOTFOUND");
    assert.deepEqual(resolver.asked, [`A ${HOST}`]);
  });

  test("family 6 asks for AAAA only", async () => {
    const resolver = fakeResolver({ v6: { [HOST]: ["2600::1"] } });
    const got = await ask(createLookup(resolver), HOST, { family: 6 });
    assert.equal(got.address, "2600::1");
    assert.deepEqual(resolver.asked, [`AAAA ${HOST}`]);
  });

  test("a hostname with no records at all is ENOTFOUND, as getaddrinfo reports it", async () => {
    const resolver = fakeResolver();
    const got = await ask(createLookup(resolver), HOST);
    assert.equal(got.err.code, "ENOTFOUND");
    assert.equal(got.err.syscall, "getaddrinfo");
    assert.equal(got.err.hostname, HOST);
    assert.match(got.err.message, /ENOTFOUND/);
  });

  test("a query that fails is ENOTFOUND too, so the startup retry still retries it", async () => {
    const resolver = fakeResolver({
      v4: { [HOST]: Object.assign(new Error("queryA ETIMEOUT"), { code: "ETIMEOUT" }) },
    });
    const got = await ask(createLookup(resolver), HOST);
    assert.equal(got.err.code, "ENOTFOUND");
    assert.equal(isRetryableAtlasError(got.err), true);
  });
});

describe("what is answered without a query", () => {
  test("an IPv4 literal is returned as it is", async () => {
    const resolver = fakeResolver();
    const got = await ask(createLookup(resolver), "127.0.0.1");
    assert.equal(got.address, "127.0.0.1");
    assert.equal(got.family, 4);
    assert.deepEqual(resolver.asked, []);
  });

  test("an IPv6 literal is returned as it is", async () => {
    const resolver = fakeResolver();
    const got = await ask(createLookup(resolver), "::1");
    assert.equal(got.address, "::1");
    assert.equal(got.family, 6);
    assert.deepEqual(resolver.asked, []);
  });

  test("localhost never depends on a public resolver", async () => {
    const resolver = fakeResolver();
    const got = await ask(createLookup(resolver), "localhost", { all: true });
    assert.deepEqual(got.all, [{ address: "127.0.0.1", family: 4 }]);
    assert.deepEqual(resolver.asked, []);
  });
});
