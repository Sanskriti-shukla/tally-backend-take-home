'use strict';

const path = require('node:path');
const { ImportRepository } = require('./database');

const databasePath = process.env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'tally.sqlite');
const repository = new ImportRepository(databasePath);
repository.close();
console.log('Database migrations are up to date');

