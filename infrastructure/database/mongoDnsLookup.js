const dns = require("node:dns");
const net = require("node:net");

/**
 * An optional DNS resolver for the MongoDB connections.
 *
 * Node resolves a socket's hostname with `dns.lookup`, which calls the operating
 * system's resolver — on Windows, whatever DNS server the network adapter was
 * handed by DHCP, usually the home router. That resolver is outside this
 * project's control, and a bad one breaks Atlas in a way that reads like an
 * Atlas outage:
 *
 *     getaddrinfo ENOTFOUND ac-…-shard-00-01.…mongodb.net
 *
 * The SRV record resolves, so the driver learns the three shard hostnames, and
 * then the lookup for one of them stalls or comes back empty. The driver cannot
 * select a server it cannot resolve, so when the host it fails on is the
 * primary, every attempt fails until the resolver recovers. Public resolvers
 * answer the same names in milliseconds, which is how a machine can be fully
 * online and still unable to reach its own cluster.
 *
 * Setting `MONGODB_DNS_SERVERS` to a comma-separated list makes the database
 * connections query those resolvers directly, over the network, bypassing the
 * operating system:
 *
 *     MONGODB_DNS_SERVERS=1.1.1.1,8.8.8.8
 *
 * Unset — the default — nothing here is used and resolution behaves exactly as
 * it did before. This is an escape hatch for a broken resolver, not a thing to
 * turn on by default: the operating system's resolver is normally the right one,
 * it caches, and it is the only one that knows a private network's own names.
 */

/** Environment variable holding the resolvers to use, when set. */
const DNS_SERVERS_ENV = "MONGODB_DNS_SERVERS";

/** How long one query may take, and how often it is retried. */
const QUERY_TIMEOUT_MS = 3000;
const QUERY_TRIES = 2;

/**
 * Splits the configured list into resolver addresses.
 * Commas, semicolons and whitespace all separate.
 */
const parseDnsServers = (raw) => {
  if (typeof raw !== "string") return [];
  return raw
    .split(/[\s,;]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
};

/** The resolvers configured for this process, or an empty list. */
const configuredDnsServers = () => parseDnsServers(process.env[DNS_SERVERS_ENV]);

/** A resolver that queries the given servers rather than the operating system. */
const createResolver = (servers) => {
  const resolver = new dns.promises.Resolver({
    timeout: QUERY_TIMEOUT_MS,
    tries: QUERY_TRIES,
  });
  resolver.setServers(servers);
  return resolver;
};

/** An error shaped like the one `dns.lookup` reports, so callers classify it alike. */
const notFound = (hostname) =>
  Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
    code: "ENOTFOUND",
    errno: -3008,
    syscall: "getaddrinfo",
    hostname,
  });

/**
 * Builds a `lookup` function with the signature `net.connect` expects, answering
 * from `resolver` — anything with `resolve4` and `resolve6` returning promises.
 */
const createLookup = (resolver) => {
  /** One family number, or 0 for "either". */
  const askedFamily = (value) => (value === 4 || value === 6 ? value : 0);

  /**
   * Asks for A records first and falls back to AAAA, unless one family was asked
   * for. Atlas publishes A records only, and asking for both is what stalls on a
   * struggling resolver.
   */
  const addressesFor = async (hostname, family) => {
    if (family === 6) {
      const only6 = await resolver.resolve6(hostname);
      return only6.map((address) => ({ address, family: 6 }));
    }

    const v4 = (await resolver.resolve4(hostname)).map((address) => ({
      address,
      family: 4,
    }));
    if (v4.length > 0 || family === 4) return v4;

    const v6 = await resolver.resolve6(hostname).catch(() => []);
    return v6.map((address) => ({ address, family: 6 }));
  };

  return (hostname, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    const opts = typeof options === "object" && options !== null ? options : {};
    const wantsAll = opts.all === true;

    const answer = (address, family) => {
      if (wantsAll) done(null, [{ address, family }]);
      else done(null, address, family);
    };

    // Answered without a query: the local MongoDB connection, and any cluster
    // addressed by address, must not depend on a public resolver.
    const literal = net.isIP(hostname);
    if (literal) {
      answer(hostname, literal);
      return;
    }
    if (hostname === "localhost") {
      answer("127.0.0.1", 4);
      return;
    }

    addressesFor(hostname, askedFamily(opts.family))
      .then((answers) => {
        if (answers.length === 0) {
          done(notFound(hostname));
          return;
        }
        if (wantsAll) done(null, answers);
        else done(null, answers[0].address, answers[0].family);
      })
      // The driver, and `isRetryableAtlasError`, recognise a resolution failure
      // by its ENOTFOUND code, so a failed query is reported as one.
      .catch(() => done(notFound(hostname)));
  };
};

let cached = null;

/**
 * The socket options the MongoDB connections are opened with.
 *
 * `{}` when no resolvers are configured, so the default behaviour is untouched.
 * Otherwise a `lookup` bound to those resolvers, and `family: 4` — Atlas is
 * IPv4-only, and not asking for AAAA records removes the lookups that stall.
 *
 * Node's own `dns.resolve*` is pointed at the same servers, because that is what
 * the driver uses for a `mongodb+srv` URI's SRV and TXT records. `dns.lookup` is
 * left alone, so no other library's resolution changes.
 */
const mongoSocketOptions = () => {
  const servers = configuredDnsServers();
  if (servers.length === 0) return {};

  const key = servers.join(", ");
  if (!cached || cached.key !== key) {
    try {
      dns.setServers(servers);
      cached = { key, lookup: createLookup(createResolver(servers)) };
      console.log(`[db-dns] resolving database hosts through ${key}`);
    } catch (err) {
      // A list the resolver refuses is a configuration mistake, not a reason to
      // refuse to start: the operating system's resolver is still there.
      console.error(`[db-dns] ignoring ${DNS_SERVERS_ENV}="${key}": ${err.message}`);
      cached = { key, lookup: null };
    }
  }

  return cached.lookup ? { family: 4, lookup: cached.lookup } : {};
};

/** Drops the memoised resolver, so a test can change the environment. */
const resetMongoDns = () => {
  cached = null;
};

module.exports = {
  DNS_SERVERS_ENV,
  QUERY_TIMEOUT_MS,
  QUERY_TRIES,
  parseDnsServers,
  configuredDnsServers,
  createResolver,
  createLookup,
  mongoSocketOptions,
  resetMongoDns,
};
