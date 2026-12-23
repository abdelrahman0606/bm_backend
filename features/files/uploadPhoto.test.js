const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const mongoose = require("mongoose");

/**
 * The upload endpoint behind every attachment in the app.
 *
 * `POST /api/v1/files-v2/upload-photo` is what the Flutter client posts to for
 * a company logo, a user's photo, a contract attachment and an employment
 * document. Two things were wrong with it, and both reached whoever was
 * uploading as a bare 500:
 *
 *  - **anything that is not an image was sent to Telegram's `sendPhoto`**,
 *    which takes images and rejects the rest. An employment document is a
 *    scan, usually a PDF, so filing one could not work at all. The sibling
 *    `uploadFileDirectly` in the same file has always decided this correctly:
 *    not a known image means send it as a document.
 *
 *  - **`saveTelegramFileToDatabase` took ten arguments against nine
 *    parameters.** It grew a `scope` where it used to take `category` and
 *    `entityId`, and these three handlers were never moved over, so the
 *    Telegram file id landed in `size` and the size in `customMetadata`. The
 *    database refused the cast, which made `withDatabase: true` fail on every
 *    file — a PNG as surely as a PDF. Nothing noticed because the only caller
 *    that passes that flag is new.
 *
 * The scope is the point of the flag: a file saved with no scope is a row
 * nothing can find again.
 */

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

const ID = "11111111-2222-3333-4444-555555555555";

let telegramCalls = [];
// The name the test is uploading, so the Telegram stub can answer the way
// Telegram does: an image or a refusal.
let uploadingName = "";
let saved = [];

// Telegram, answering the way Telegram does: `sendPhoto` refuses a non-image.
define("./files_telegram/telegramApi", {
  getFileInfo: async () => ({ file_path: "documents/file_7.pdf" }),
  makeApiRequest: async () => ({ ok: true }),
  makeApiRequestForm: async (method) => {
    telegramCalls.push(method);
    if (method === "sendPhoto") {
      // Telegram's own answer for a non-image sent to sendPhoto. It is the
      // whole reason a PDF could not be filed.
      const name = uploadingName;
      if (!/\.(jpg|jpeg|png|webp|gif)$/i.test(name)) {
        return { ok: false, description: "Bad Request: IMAGE_PROCESS_FAILED" };
      }
      return {
        ok: true,
        result: {
          photo: [
            { file_id: "SMALL", file_size: 900, width: 90, height: 90 },
            { file_id: "BIG", file_size: 240000, width: 1200, height: 1200 },
          ],
        },
      };
    }
    return {
      ok: true,
      result: {
        document: {
          file_id: "BQACAgQAAx",
          file_name: "passport-2027.pdf",
          file_size: 240000,
        },
      },
    };
  },
  getChat: async () => ({}),
  getUpdates: async () => ({}),
  sendMessage: async () => ({}),
});

define("./files_telegram/telegramConfig", {
  BOT_TOKEN: "test-token",
  CHAT_ID: "-100123",
});

// The real schema, validated but not connected, so a wrong type fails here
// exactly as it fails in the database.
const { FileModel: RealFileModel, FileSourceType } = require("./fileModel");

define("./fileModel", {
  FileSourceType,
  FileModel: {
    findById: async () => null,
    create: async (doc) => {
      await new RealFileModel(doc).validate();
      saved.push(doc);
      return { toObject: () => ({ ...doc, id: doc._id }) };
    },
  },
});

const service = require("./files_telegram/filesTelegramService");

const fakeRes = () => {
  const res = {};
  res.status = (code) => {
    res.code = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

const upload = async (fileName, { withDatabase = false, scope } = {}) => {
  telegramCalls = [];
  saved = [];
  uploadingName = fileName;

  const req = {
    headers: { "content-type": "multipart/form-data; boundary=x" },
    body: {
      id: ID,
      withDatabase: String(withDatabase),
      source: "telegram",
      ...(scope === undefined ? {} : scope),
    },
    file: { buffer: Buffer.from("scan bytes"), originalname: fileName },
  };

  const res = fakeRes();
  let thrown = null;
  try {
    await service.uploadPhoto(req, res, (error) => {
      throw error;
    });
  } catch (error) {
    thrown = error;
  }
  return { res, thrown, telegramCalls, saved };
};

test("a document is sent as a document, not as a photo", async (t) => {
  await t.test("a pdf does not go through sendPhoto", async () => {
    const { thrown, telegramCalls } = await upload("passport-2027.pdf");

    assert.equal(thrown, null);
    assert.deepEqual(telegramCalls, ["sendDocument"]);
  });

  await t.test("nor does a file with no extension at all", async () => {
    // `getFileExtension` returns null here, which the mime lookup used to
    // call `.toLowerCase()` on.
    const { thrown, telegramCalls } = await upload("scan", {
      withDatabase: true,
    });

    assert.equal(thrown, null);
    assert.deepEqual(telegramCalls, ["sendDocument"]);
  });

  await t.test("a jpeg still goes as a photo", async () => {
    // Not a detail: a photo comes back in Telegram's own sizes, and the
    // screens that show an avatar read them.
    const { thrown, telegramCalls } = await upload("portrait.jpg");

    assert.equal(thrown, null);
    assert.deepEqual(telegramCalls, ["sendPhoto"]);
  });

  await t.test("a png goes as a document, to keep it lossless", async () => {
    const { telegramCalls } = await upload("logo.png");

    assert.deepEqual(telegramCalls, ["sendDocument"]);
  });
});

test("saving to the database", async (t) => {
  await t.test("a pdf with withDatabase does not fail the cast", async () => {
    const { thrown, res, saved } = await upload("passport-2027.pdf", {
      withDatabase: true,
    });

    assert.equal(thrown, null);
    assert.equal(res.code, 200);
    assert.equal(saved.length, 1);
    // The size, not the Telegram file id that used to land in this field.
    assert.equal(saved[0].size, 240000);
    assert.equal(typeof saved[0].size, "number");
  });

  await t.test("an image with withDatabase was broken too", async () => {
    const { thrown, saved } = await upload("logo.png", { withDatabase: true });

    assert.equal(thrown, null);
    assert.equal(saved[0].size, 240000);
  });

  // A row is only as good as what a client can do with it, and what a client
  // does with a replica is fetch its `path`. This used to hold the Telegram
  // file path — `documents/file_7.pdf`, which is not a thing anything can
  // fetch — so an employment document read back as a file that would not
  // open. The proxy URL carries that path in its own `path=` parameter, so
  // holding the URL loses nothing.
  await t.test("the replica path is one a client can fetch", async () => {
    const { saved } = await upload("passport-2027.pdf", {
      withDatabase: true,
    });

    const replica = saved[0].replicas[0];
    assert.equal(saved[0].replicas.length, 1);
    assert.equal(replica.sourceType, FileSourceType.TELEGRAM);
    assert.ok(
      replica.path.startsWith("/files-v2?"),
      `replica path is not fetchable: ${replica.path}`,
    );
    // Nothing was dropped on the way: the Telegram path is in the URL, and
    // the file id is beside it, which is what the proxy re-resolves with when
    // the path has expired.
    assert.match(replica.path, /path=documents%2Ffile_7.pdf/);
    assert.equal(replica.connectionInfo.fileId, "BQACAgQAAx");
  });

  await t.test("an id is still required", async () => {
    const req = {
      headers: { "content-type": "multipart/form-data; boundary=x" },
      body: { withDatabase: "true", source: "telegram" },
      file: { buffer: Buffer.from("x"), originalname: "a.pdf" },
    };
    const res = fakeRes();
    let thrown = null;
    try {
      await service.uploadPhoto(req, res, (error) => {
        throw error;
      });
    } catch (error) {
      thrown = error;
    }

    assert.notEqual(thrown, null);
    assert.equal(thrown.statusCode, 400);
  });
});

test("the scope the file hangs off", async (t) => {
  await t.test("json scope is stored", async () => {
    const { saved } = await upload("passport-2027.pdf", {
      withDatabase: true,
      scope: { scope: JSON.stringify({ employee: "u1", document: "d1" }) },
    });

    assert.deepEqual(saved[0].scope, { employee: "u1", document: "d1" });
  });

  await t.test("a form-flattened scope is stored", async () => {
    // What a multipart encoder does with a nested map.
    const { saved } = await upload("passport-2027.pdf", {
      withDatabase: true,
      scope: { "scope[employee]": "u1", "scope[company]": "c1" },
    });

    assert.deepEqual(saved[0].scope, { employee: "u1", company: "c1" });
  });

  await t.test("a value that is not a string is made one", async () => {
    // The field is a Map of String, and a number in it is a cast error —
    // another 500 that says nothing to whoever uploaded the file.
    const { thrown, saved } = await upload("passport-2027.pdf", {
      withDatabase: true,
      scope: { scope: JSON.stringify({ index: 3 }) },
    });

    assert.equal(thrown, null);
    assert.deepEqual(saved[0].scope, { index: "3" });
  });

  await t.test("the older category and entityId are not dropped", async () => {
    const { saved } = await upload("passport-2027.pdf", {
      withDatabase: true,
      scope: { category: "hr_document", entityId: "u1" },
    });

    assert.deepEqual(saved[0].scope, { category: "hr_document", entity: "u1" });
  });

  await t.test("a broken scope is empty, not a failed upload", async () => {
    const { thrown, saved } = await upload("passport-2027.pdf", {
      withDatabase: true,
      scope: { scope: "{not json" },
    });

    assert.equal(thrown, null);
    assert.deepEqual(saved[0].scope, {});
  });
});
