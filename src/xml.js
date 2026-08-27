'use strict';

const { SaxesParser } = require('saxes');
const { AppError } = require('./errors');

function isLegalXmlCharacter(codePoint) {
  return codePoint === 0x9 || codePoint === 0xA || codePoint === 0xD ||
    (codePoint >= 0x20 && codePoint <= 0xD7FF) ||
    (codePoint >= 0xE000 && codePoint <= 0xFFFD) ||
    (codePoint >= 0x10000 && codePoint <= 0x10FFFF);
}

function decodeXml(bytes) {
  let encoding = 'UTF-8';
  let offset = 0;

  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    offset = 3;
  } else if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    encoding = 'UTF-16LE';
    offset = 2;
  } else if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    encoding = 'UTF-16BE';
    offset = 2;
  }

  try {
    const decoderLabel = encoding === 'UTF-8' ? 'utf-8' : encoding.toLowerCase();
    const text = new TextDecoder(decoderLabel, { fatal: true }).decode(bytes.subarray(offset));
    return { text, encoding };
  } catch {
    throw new AppError(422, 'invalid_encoding', `The uploaded file is not valid ${encoding} text`);
  }
}

function sanitizeIllegalXmlCharacters(text) {
  let changedReferences = 0;
  let changedLiterals = 0;

  let sanitized = text.replace(/&#(?:x([0-9a-fA-F]+)|([0-9]+));/g, (match, hex, decimal) => {
    const codePoint = Number.parseInt(hex || decimal, hex ? 16 : 10);
    if (!Number.isFinite(codePoint) || !isLegalXmlCharacter(codePoint)) {
      changedReferences += 1;
      return '\uFFFD';
    }
    return match;
  });

  sanitized = Array.from(sanitized, (character) => {
    if (!isLegalXmlCharacter(character.codePointAt(0))) {
      changedLiterals += 1;
      return '\uFFFD';
    }
    return character;
  }).join('');

  const warnings = [];
  if (changedReferences > 0) {
    warnings.push({
      code: 'invalid_xml_character_reference_replaced',
      message: `Replaced ${changedReferences} illegal XML character reference(s) with U+FFFD; original bytes were retained`
    });
  }
  if (changedLiterals > 0) {
    warnings.push({
      code: 'invalid_xml_character_replaced',
      message: `Replaced ${changedLiterals} illegal XML character(s) with U+FFFD; original bytes were retained`
    });
  }
  return { text: sanitized, warnings };
}

function parseXml(text) {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)) {
    throw new AppError(422, 'unsafe_xml', 'DTD and entity declarations are not accepted');
  }

  const parser = new SaxesParser({ xmlns: false });
  const stack = [];
  let root = null;
  let parseError = null;

  parser.on('opentag', (tag) => {
    const attributes = {};
    for (const [name, attribute] of Object.entries(tag.attributes)) {
      attributes[name] = typeof attribute === 'string' ? attribute : attribute.value;
    }
    const node = { name: tag.name, attributes, children: [], textParts: [] };
    if (stack.length > 0) stack.at(-1).children.push(node);
    else if (root === null) root = node;
    stack.push(node);
  });
  parser.on('text', (value) => {
    if (stack.length > 0) stack.at(-1).textParts.push(value);
  });
  parser.on('cdata', (value) => {
    if (stack.length > 0) stack.at(-1).textParts.push(value);
  });
  parser.on('closetag', () => stack.pop());
  parser.on('doctype', () => {
    parseError = new AppError(422, 'unsafe_xml', 'DTD declarations are not accepted');
  });
  parser.on('error', (error) => {
    parseError = new AppError(422, 'invalid_xml', `The uploaded file is not well-formed XML: ${error.message}`);
  });

  try {
    parser.write(text).close();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw parseError || new AppError(422, 'invalid_xml', 'The uploaded file is not well-formed XML');
  }
  if (parseError) throw parseError;
  if (!root) throw new AppError(422, 'invalid_xml', 'The uploaded file contains no XML root element');
  return root;
}

function decodeAndParse(bytes) {
  const decoded = decodeXml(bytes);
  const sanitized = sanitizeIllegalXmlCharacters(decoded.text);
  return {
    root: parseXml(sanitized.text),
    detectedEncoding: decoded.encoding,
    warnings: sanitized.warnings
  };
}

module.exports = { decodeAndParse };

