// Opt-in persona component. Nothing here runs unless a caller imports it.
const { loadPersona, validatePersona, listPersonas } = require('./data');
const { createPersonaAgent, personaApiKey } = require('./agent');
const { buildConversation, writeConversation } = require('./conversation');
const { writeCandidateLog } = require('./candidate-log');
const { buildMessages, SYSTEM_RULES } = require('./prompt');

module.exports = {
  loadPersona,
  validatePersona,
  listPersonas,
  createPersonaAgent,
  personaApiKey,
  buildConversation,
  writeConversation,
  writeCandidateLog,
  buildMessages,
  SYSTEM_RULES,
};
