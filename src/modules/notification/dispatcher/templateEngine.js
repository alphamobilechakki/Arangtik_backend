/**
 * Template Engine for Dynamic Notification Rendering & Validation
 * Handles {{variable}} interpolation, locale fallback, and admin syntax linting.
 */

const PLACEHOLDER_REGEX = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

/**
 * Interpolate {{variable}} placeholders in a string.
 * Missing variables resolve to empty string or fallback without throwing.
 */
function interpolate(templateStr = '', variables = {}) {
  if (!templateStr || typeof templateStr !== 'string') {
    return '';
  }

  return templateStr.replace(PLACEHOLDER_REGEX, (match, key) => {
    if (
      variables &&
      Object.prototype.hasOwnProperty.call(variables, key) &&
      variables[key] !== undefined &&
      variables[key] !== null
    ) {
      return String(variables[key]);
    }
    return '';
  });
}

/**
 * Resolve localized title, body, deepLink, collapseKey, and action buttons.
 */
function resolveLocalizedContent(template, language = 'en', variables = {}) {
  const lang = template?.languages?.[language]?.title ? language : 'en';
  const langPack = template?.languages?.[lang] || template?.languages?.en || {};

  const title = interpolate(langPack.title || '', variables).trim();
  const body = interpolate(langPack.body || '', variables).trim();
  const deepLink = interpolate(template?.fcmConfig?.deepLink || '', variables).trim();

  const collapsePrefix = template?.fcmConfig?.collapseKeyPrefix || '';
  const collapseKey =
    collapsePrefix && variables?.orderId
      ? `${collapsePrefix}${variables.orderId}`
      : collapsePrefix && variables?.roomId
        ? `${collapsePrefix}${variables.roomId}`
        : collapsePrefix && variables?.sessionId
          ? `${collapsePrefix}${variables.sessionId}`
          : '';

  const actions = Array.isArray(template?.fcmConfig?.actions)
    ? template.fcmConfig.actions.map((action) => ({
        id: action.id,
        title: interpolate(action.title, variables).trim(),
        deepLink: interpolate(action.deepLink || '', variables).trim(),
      }))
    : [];

  return {
    language: lang,
    title,
    body,
    deepLink,
    collapseKey,
    actions,
  };
}

/**
 * Validate template syntax and variable whitelist before saving in Admin Panel.
 * Catches unclosed braces, empty placeholders, and unknown variable names.
 */
function validateTemplateSyntax(text = '', allowedVariables = []) {
  const errors = [];
  const usedVariables = [];

  if (typeof text !== 'string') {
    return { valid: false, errors: ['Template text must be a string'], usedVariables };
  }

  // Check for empty braces {{}}
  if (/\{\{\s*\}\}/.test(text)) {
    errors.push('Empty placeholder {{}} is not allowed');
  }

  // Check for unbalanced {{ or }}
  const openCount = (text.match(/\{\{/g) || []).length;
  const closeCount = (text.match(/\}\}/g) || []).length;
  if (openCount !== closeCount) {
    errors.push('Unbalanced placeholder braces ({{ or }}) detected');
  }

  // Extract used variables and check against whitelist if provided
  let match;
  const regex = new RegExp(PLACEHOLDER_REGEX.source, 'g');
  while ((match = regex.exec(text)) !== null) {
    const varName = match[1];
    if (!usedVariables.includes(varName)) {
      usedVariables.push(varName);
    }
    if (
      Array.isArray(allowedVariables) &&
      allowedVariables.length > 0 &&
      !allowedVariables.includes(varName)
    ) {
      errors.push(
        `Unknown variable "{{${varName}}}". Allowed variables: ${allowedVariables.join(', ')}`
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    usedVariables,
  };
}

module.exports = {
  interpolate,
  resolveLocalizedContent,
  validateTemplateSyntax,
};
