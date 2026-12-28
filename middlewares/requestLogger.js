/**
 * One line per request, in production too.
 *
 * It used to be on in development only, so the server's log stayed empty
 * whatever happened. The path is logged without its query, which can carry
 * tokens.
 */
const morgan = require("morgan");

morgan.token("path", (req) => (req.originalUrl || req.url).split("?")[0]);

const requestLogger = () =>
  morgan(
    process.env.NODE_ENV === "development"
      ? "dev"
      : ":date[iso] :method :path :status :response-time[0]ms",
  );

module.exports = { requestLogger };
