const INDENT = '  ';

function isWhitespace(character) {
  return character === ' ' || character === '\n' || character === '\r' || character === '\t';
}

function isValidJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Re-indents JSON text without parsing its values, so large integers, number spelling
 * and duplicate keys stay exactly as the server sent them. Returns null when `text` is not JSON.
 */
function formatJsonText(text) {
  if (!/^\s*[[{]/.test(text) || !isValidJson(text)) {
    return null;
  }

  let output = '';
  let depth = 0;
  let inString = false;

  for (let index = 0; index < text.length; index++) {
    const character = text[index];

    if (inString) {
      output += character;
      if (character === '\\') {
        output += text[++index];
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (isWhitespace(character)) {
      continue;
    }

    if (character === '"') {
      inString = true;
      output += character;
    } else if (character === '{' || character === '[') {
      let next = index + 1;
      while (isWhitespace(text[next])) {
        next++;
      }
      const closing = character === '{' ? '}' : ']';
      if (text[next] === closing) {
        output += character + closing;
        index = next;
      } else {
        depth++;
        output += `${character}\n${INDENT.repeat(depth)}`;
      }
    } else if (character === '}' || character === ']') {
      depth--;
      output += `\n${INDENT.repeat(depth)}${character}`;
    } else if (character === ',') {
      output += `,\n${INDENT.repeat(depth)}`;
    } else if (character === ':') {
      output += ': ';
    } else {
      output += character;
    }
  }
  return output;
}

module.exports = { formatJsonText };
