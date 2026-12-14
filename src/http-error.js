// An error whose message is safe to show to the client, with the HTTP status to answer with.
function httpError(statusCode, message, extra = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.expose = true;
  Object.assign(error, extra);
  return error;
}

const badRequest = message => httpError(400, message);

module.exports = { httpError, badRequest };
