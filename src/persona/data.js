// Persona files are data, not code. This module loads and checks them.
const fs = require('fs');
const path = require('path');

const PERSONAS_DIR = path.join(__dirname, '..', '..', 'personas');
const SLUG = /^[a-z0-9][a-z0-9-]*$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;

function validatePersona(data) {
  const errors = [];
  if (!isPlainObject(data)) return { ok: false, errors: ['persona must be a JSON object'] };
  if (data.schema !== 1) errors.push('schema must be 1');
  if (!nonEmpty(data.id) || !SLUG.test(data.id)) errors.push('id must be a lowercase slug');
  if (!nonEmpty(data.name)) errors.push('name must be a non-empty string');
  if (data.fictional !== true) errors.push('fictional must be true');
  if (!nonEmpty(data.disclaimer)) errors.push('disclaimer must be a non-empty string');
  if (!isPlainObject(data.facts)) errors.push('facts must be an object');
  if (!isPlainObject(data.answers)) errors.push('answers must be an object');
  if (!isPlainObject(data.guardrails)) errors.push('guardrails must be an object');
  if (!isPlainObject(data.voice) || !nonEmpty(data.voice.voice)) errors.push('voice.voice must be a non-empty string');
  return { ok: errors.length === 0, errors };
}

function personaPath(idOrFile) {
  const value = String(idOrFile || '');
  if (!value) return null;
  if (path.isAbsolute(value) || value.endsWith('.json') || value.includes(path.sep) || value.includes('/')) return path.resolve(value);
  return path.join(PERSONAS_DIR, `${value}.json`);
}

function loadPersona(idOrFile) {
  const file = personaPath(idOrFile);
  if (!file || !fs.existsSync(file)) throw new Error(`persona file not found: ${file || idOrFile}`);
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const data = JSON.parse(raw);
  const check = validatePersona(data);
  if (!check.ok) throw new Error(`invalid persona ${file}: ${check.errors.join('; ')}`);
  return { ...data, _file: file };
}

function listPersonas() {
  if (!fs.existsSync(PERSONAS_DIR)) return [];
  return fs.readdirSync(PERSONAS_DIR)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.replace(/\.json$/i, ''))
    .sort();
}

module.exports = { loadPersona, validatePersona, listPersonas, PERSONAS_DIR };
