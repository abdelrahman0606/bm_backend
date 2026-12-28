const sendErrorDev = (err, res) => {
  res.status(err.statusCode).json({
    status: err.status,
    message: err.message,
    error: err,
    stack: err.stack,
  });
};
const sendErrorProd = (err, res) => {
  res.status(err.statusCode).json({
    status: err.status,
    message: err.message,
  });
};
const globalError = (err, req, res, next) => {
  err.statusCode = err.statusCode || 500;
  err.status = err.status || "error";
  // The caller gets the message; the reason stays here, for whoever runs this.
  if (err.statusCode >= 500) {
    const path = (req.originalUrl || req.url || "").split("?")[0];
    console.error(`[error] ${req.method} ${path} ${err.statusCode}: ${err.stack || err.message}`);
  }

  if (process.env.NODE_ENV === "development") {
    sendErrorDev(err, res);
  } else {
    sendErrorProd(err, res);
  }
};

module.exports = globalError;
