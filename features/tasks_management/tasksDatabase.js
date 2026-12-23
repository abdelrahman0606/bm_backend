const mongoose = require("mongoose");
const {
  mongoSocketOptions,
} = require("../../infrastructure/database/mongoDnsLookup");

// This connection points at the same Atlas cluster as MONGODB_URI, so it needs
// the same resolver treatment: empty unless MONGODB_DNS_SERVERS is set.
const tasksDb = mongoose.createConnection(
  process.env.TASKS_MONGODB_URI,
  mongoSocketOptions(),
);

tasksDb.on("connected", () => {
  console.log(`Connected to the tasks management database successfully`);
});

tasksDb.on("error", (err) => {
  console.error("Tasks management database connection error:", err);
});

module.exports = tasksDb;
