const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ADDRESS = /^\+?[0-9]{4,15}$/;
const MESSAGE = /^[A-Za-z0-9 .,!?-]{1,160}$/;
const CONTACT_KEYS = new Set(['contactId', 'address', 'labOnly']);
const TEMPLATE_KEYS = new Set(['templateId', 'body', 'typingCadenceMs']);

function rejectUnknown(value, allowed, label) {
  const key = Object.keys(value).find((candidate) => !allowed.has(candidate));
  if (key) throw new Error(`${label} field is not allowed: ${key}`);
}

export function validateSmsContact(value, expectedId = value?.contactId) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SMS contact must be an object');
  rejectUnknown(value, CONTACT_KEYS, 'SMS contact');
  const contactId = expectedId ?? value.contactId;
  if (typeof contactId !== 'string' || !PROFILE_ID.test(contactId)) throw new Error('SMS contact id is invalid');
  if (value.contactId !== undefined && value.contactId !== contactId) throw new Error('SMS contact id does not match its allowlist key');
  if (typeof value.address !== 'string' || !ADDRESS.test(value.address)) throw new Error('SMS contact address is invalid');
  if (value.labOnly !== true) throw new Error('SMS contacts must be explicitly marked labOnly');
  return { contactId, address: value.address, labOnly: true };
}

export function validateSmsTemplate(value, expectedId = value?.templateId) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SMS template must be an object');
  rejectUnknown(value, TEMPLATE_KEYS, 'SMS template');
  const templateId = expectedId ?? value.templateId;
  if (typeof templateId !== 'string' || !PROFILE_ID.test(templateId)) throw new Error('SMS template id is invalid');
  if (value.templateId !== undefined && value.templateId !== templateId) throw new Error('SMS template id does not match its allowlist key');
  if (typeof value.body !== 'string' || !MESSAGE.test(value.body)) {
    throw new Error('SMS template body must contain 1 to 160 approved ASCII characters');
  }
  const typingCadenceMs = value.typingCadenceMs ?? 80;
  if (!Number.isSafeInteger(typingCadenceMs) || typingCadenceMs < 30 || typingCadenceMs > 500) {
    throw new Error('SMS typing cadence must be between 30 and 500 milliseconds');
  }
  return { templateId, body: value.body, typingCadenceMs };
}

