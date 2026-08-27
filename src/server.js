'use strict';

const { createApp } = require('./app');

const port = Number.parseInt(process.env.PORT || '3000', 10);
const { app, repository } = createApp();
const server = app.listen(port, () => {
  console.log(`Tally ingestion service listening on port ${port}`);
});

function shutdown() {
  server.close(() => {
    repository.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

