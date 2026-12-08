const EVENT_TYPES = Object.freeze({
  NOTIFICATION: "notification",
  CALL: "call",
  TYPING: "typing",
  USER: "user",
  /** Emitted by the Telegram Updates Service for any inbound Telegram update. */
  TELEGRAM_UPDATE: "telegram:update",
  /**
   * Device Policy Management.
   *
   * One type for the whole feature, with the change named in the event's
   * `action` (`device.enrolled`, `policy.assigned`, `request.approved`…).
   * The client registers one handler for the type and routes on the action,
   * which is also how the audit actions are named — so the live feed and the
   * audit trail use one vocabulary rather than two.
   */
  DEVICE_CONTROL: "device-control",
  /**
   * Gmail.
   *
   * One type for the feature, with the change named in the event's `action`
   * (`message.received`, `message.sent`, `sync.completed`...), the same shape
   * Device Control uses: a client registers one handler and routes on the
   * action, and the action vocabulary is also what the Gmail operation log
   * records, so the live feed and the audit trail read alike.
   */
  GMAIL: "gmail",
  /**
   * Social Media publishing.
   *
   * One type for the feature, with the change named in the event's `action`
   * (`post.created`, `target.queued`, `target.published`, `target.failed`,
   * `schedule.fired`, `account.needs_attention`...), the same shape Gmail and
   * Device Control use. The Flutter client registers a single handler for
   * `social_media` and routes on the action — see
   * `lib/features/social_media/websocket/social_media_event.dart`, whose
   * `SocialEventAction.fromName` is the authority on the action vocabulary.
   */
  SOCIAL_MEDIA: "social_media",
});

module.exports = { EVENT_TYPES };
