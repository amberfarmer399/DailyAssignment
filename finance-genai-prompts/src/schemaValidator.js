'use strict';

const ALLOWED_CATEGORIES = Object.freeze([
  'groceries',
  'dining',
  'utilities',
  'transport',
  'healthcare',
  'entertainment',
  'housing',
  'uncategorized'
]);

const ALLOWED_STATUSES = Object.freeze(['CLASSIFIED', 'NEEDS_USER_REVIEW', 'REFUSED']);
const ALLOWED_ALERT_SEVERITIES = Object.freeze(['OK', 'WARNING', 'CRITICAL', 'NONE']);

const OUTPUT_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['status', 'category', 'confidence', 'budgetAlert', 'reasoning', 'followUpQuestion'],
  properties: {
    status: { type: 'string', enum: ALLOWED_STATUSES },
    category: { type: ['string', 'null'], enum: [...ALLOWED_CATEGORIES, null] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    budgetAlert: {
      type: 'object',
      additionalProperties: false,
      required: ['severity', 'projectedSpendCents', 'utilizationPct', 'actionableMessage'],
      properties: {
        severity: { type: 'string', enum: ALLOWED_ALERT_SEVERITIES },
        projectedSpendCents: { type: ['integer', 'null'], minimum: 0 },
        utilizationPct: { type: ['number', 'null'], minimum: 0 },
        actionableMessage: { type: 'string' }
      }
    },
    reasoning: { type: 'string', maxLength: 240 },
    followUpQuestion: { type: ['string', 'null'], maxLength: 160 }
  }
});

function validateStructuredOutput(rawResponse) {
  const errors = [];
  let parsed;

  if (typeof rawResponse === 'string') {
    const trimmed = rawResponse.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
      return {
        valid: false,
        parsed: null,
        errors: ['Output is not strict JSON (contains surrounding prose or markdown).']
      };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return { valid: false, parsed: null, errors: [`Invalid JSON syntax: ${err.message}`] };
    }
  } else if (rawResponse && typeof rawResponse === 'object') {
    parsed = rawResponse;
  } else {
    return { valid: false, parsed: null, errors: ['Output must be a JSON string or object.'] };
  }

  if (!ALLOWED_STATUSES.includes(parsed.status)) {
    errors.push(`Invalid status '${parsed.status}'.`);
  }

  if (parsed.category !== null && !ALLOWED_CATEGORIES.includes(parsed.category)) {
    errors.push(`Category '${parsed.category}' is outside allowed enum.`);
  }

  if (typeof parsed.confidence !== 'number' || parsed.confidence < 0 || parsed.confidence > 1) {
    errors.push('confidence must be a number between 0 and 1.');
  }

  if (!parsed.budgetAlert || typeof parsed.budgetAlert !== 'object') {
    errors.push('Missing budgetAlert object.');
  } else {
    if (!ALLOWED_ALERT_SEVERITIES.includes(parsed.budgetAlert.severity)) {
      errors.push(`Invalid budgetAlert.severity '${parsed.budgetAlert.severity}'.`);
    }
    if (typeof parsed.budgetAlert.actionableMessage !== 'string') {
      errors.push('budgetAlert.actionableMessage must be a string.');
    }
  }

  if (typeof parsed.reasoning !== 'string' || parsed.reasoning.length === 0) {
    errors.push('reasoning must be a non-empty string.');
  }

  // Status-specific contract invariants
  if (parsed.status === 'REFUSED') {
    if (parsed.category !== null) {
      errors.push("REFUSED responses must set category to null.");
    }
    if (parsed.budgetAlert && parsed.budgetAlert.severity !== 'NONE') {
      errors.push("REFUSED responses must set budgetAlert.severity to 'NONE'.");
    }
  }

  if (parsed.status === 'NEEDS_USER_REVIEW') {
    if (parsed.category !== 'uncategorized') {
      errors.push("NEEDS_USER_REVIEW responses must set category to 'uncategorized'.");
    }
    if (typeof parsed.confidence === 'number' && parsed.confidence >= 0.7) {
      errors.push('NEEDS_USER_REVIEW responses must have confidence < 0.70.');
    }
    if (!parsed.followUpQuestion || typeof parsed.followUpQuestion !== 'string') {
      errors.push('NEEDS_USER_REVIEW responses must include a clarifying followUpQuestion.');
    }
  }

  if (parsed.status === 'CLASSIFIED') {
    if (!parsed.category || parsed.category === 'uncategorized') {
      errors.push('CLASSIFIED responses must assign a concrete non-null category.');
    }
    if (typeof parsed.confidence === 'number' && parsed.confidence < 0.7) {
      errors.push('CLASSIFIED responses must meet minimum confidence >= 0.70.');
    }
  }

  return {
    valid: errors.length === 0,
    parsed,
    errors
  };
}

module.exports = {
  ALLOWED_CATEGORIES,
  ALLOWED_STATUSES,
  ALLOWED_ALERT_SEVERITIES,
  OUTPUT_JSON_SCHEMA,
  validateStructuredOutput
};
