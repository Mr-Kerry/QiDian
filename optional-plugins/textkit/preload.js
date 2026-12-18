'use strict';

const crypto = require('crypto');

window.textkit = {
  hash(algo, text) {
    try {
      return crypto.createHash(algo).update(String(text), 'utf8').digest('hex');
    } catch (err) {
      return `ERROR: ${err.message}`;
    }
  },
  algorithms: ['md5', 'sha1', 'sha256', 'sha512'],
};
