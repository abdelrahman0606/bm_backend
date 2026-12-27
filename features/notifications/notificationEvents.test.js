const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");

const {
  createEventDispatcher,
  setEventDispatcher,
} = require("../../core/events/eventDispatcher");
const { EVENT_TYPES } = require("../../core/events/eventTypes");
const SocketGateway = require("../../infrastructure/realtime/socketGateway");

const NotificationService = require("./notificationService");
const NotificationModel = require("./notificationModel");
const UserModel = require("../users/userModel");
const firebaseService = require("./firebaseService");

/**
 * What a notification looks like once it leaves this process.
 *
 * The live notification was sent by calling the socket gateway directly, with
 * the event name where the gateway expects the whole envelope and the
 * notification where it expects its options. The gateway duly emitted
 * `("event", "new_notification")` — so the client was handed a bare word
 * instead of an envelope, could not parse it, and the notification itself was
 * never on the wire at all. These tests hold the shape that goes out.
 */

/** A gateway that writes down what it was asked to send. */
const recorder = () => {
  const sent = [];
  return {
    sent,
    gateway: {
      publish: (event) => sent.push({ to: null, event }),
      broadcast: (event) => sent.push({ to: null, event }),
      sendToUser: (userId, event) => sent.push({ to: String(userId), event }),
      sendToRoom: (roomId, event) => sent.push({ to: String(roomId), event }),
    },
  };
};

const USER = "507f1f77bcf86cd799439011";
const SENDER = "507f1f77bcf86cd799439022";

const notificationInput = (overrides = {}) => ({
  companyId: "507f1f77bcf86cd799439033",
  userId: USER,
  type: "task",
  priority: "high",
  title: "A task is due",
  body: "Finish the HR contract import",
  createdBy: SENDER,
  action: { type: "route", entityId: "507f1f77bcf86cd799439044", route: "/hr" },
  metadata: { taskId: "507f1f77bcf86cd799439044" },
  ...overrides,
});

describe("the live notification that leaves this process", () => {
  let sink;
  const original = {};

  beforeEach(() => {
    sink = recorder();
    setEventDispatcher(createEventDispatcher(sink.gateway));

    original.findById = UserModel.findById;
    original.create = NotificationModel.create;
    original.sendToTokens = firebaseService.sendToTokens;

    UserModel.findById = async (id) => ({
      _id: String(id),
      id: String(id),
      devicesTokens: [],
    });
    // A saved notification, as the schema hands it back: `_id` already
    // renamed to `id` by the model's toObject transform.
    NotificationModel.create = async (doc) => ({
      ...doc,
      _id: "507f1f77bcf86cd799439055",
      toObject: () => ({
        ...doc,
        id: "507f1f77bcf86cd799439055",
        isRead: false,
        createdAt: "2026-12-26T01:00:00.000Z",
        updatedAt: "2026-12-26T01:00:00.000Z",
      }),
    });
    firebaseService.sendToTokens = async () => null;
  });

  afterEach(() => {
    UserModel.findById = original.findById;
    NotificationModel.create = original.create;
    firebaseService.sendToTokens = original.sendToTokens;
    setEventDispatcher(createEventDispatcher(recorder().gateway));
  });

  test("it goes out as an envelope, not as a bare event name", async () => {
    await NotificationService.sendNotification(notificationInput());

    assert.equal(sink.sent.length, 1);
    const { event } = sink.sent[0];
    assert.equal(
      typeof event,
      "object",
      "the gateway must be handed the envelope, never the event name",
    );
    assert.equal(event.type, EVENT_TYPES.NOTIFICATION);
    assert.equal(event.action, "notification.created");
    assert.equal(event.version, "1.0");
    assert.ok(event.id, "an envelope carries its own id");
    assert.ok(event.createdAt, "an envelope carries the time it was made");
  });

  test("the payload is the notification itself, unwrapped", async () => {
    // The Flutter handler reads it as NotificationModel.fromJson(payload), so
    // a `{ notification: ... }` wrapper would leave every field missing.
    await NotificationService.sendNotification(notificationInput());

    const { payload } = sink.sent[0].event;
    assert.equal(payload.title, "A task is due");
    assert.equal(payload.body, "Finish the HR contract import");
    assert.equal(payload.type, "task");
    assert.equal(payload.priority, "high");
    assert.equal(payload.id, "507f1f77bcf86cd799439055");
    assert.deepEqual(payload.action, {
      type: "route",
      entityId: "507f1f77bcf86cd799439044",
      route: "/hr",
    });
    assert.equal(
      payload.notification,
      undefined,
      "the notification must not be wrapped in a field of its own",
    );
  });

  test("it reaches the user it is for, and nobody else", async () => {
    await NotificationService.sendNotification(notificationInput());

    assert.equal(sink.sent.length, 1);
    assert.equal(sink.sent[0].to, USER);
  });

  test("a notification that was not stored still goes out whole", async () => {
    await NotificationService.sendNotification(
      notificationInput({ withDatabase: false }),
    );

    assert.equal(sink.sent.length, 1);
    const { payload } = sink.sent[0].event;
    assert.equal(payload.title, "A task is due");
    assert.equal(payload.userId, USER);
    assert.equal(
      payload.toObject,
      undefined,
      "the in-memory stand-in must not carry its own helper into the payload",
    );
  });
});

describe("what the gateway puts on the wire", () => {
  test("sendToUser emits one 'event' frame carrying the envelope", () => {
    const frames = [];
    const io = {
      to(room) {
        return {
          emit: (...args) => frames.push({ room, args }),
        };
      },
    };
    const gateway = new SocketGateway(io, null);
    const envelope = {
      id: "e1",
      type: "notification",
      action: "notification.created",
      version: "1.0",
      createdAt: "2026-12-26T01:00:00.000Z",
      payload: { title: "A task is due" },
    };

    gateway.sendToUser(USER, envelope);

    assert.equal(frames.length, 1);
    assert.equal(frames[0].room, `user:${USER}`);
    assert.equal(frames[0].args[0], "event");
    assert.deepEqual(
      frames[0].args[1],
      envelope,
      'the second argument of the frame is the envelope — a client reads it '
        + 'as the event, so a string here is a notification lost',
    );
  });
});
