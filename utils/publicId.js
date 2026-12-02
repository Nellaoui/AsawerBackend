const path = require('path');

// Cloudinary refuses a public_id that ends with a space (or has odd symbols).
// Phone and PC file names like "ring .jpg" gave "ring " and the upload failed.
// Keep letters, numbers, "-" and "_"; everything else becomes "_".
function safePublicId(filename, fallback = 'image') {
  const base = path.parse(String(filename || '')).name;
  const clean = base
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return clean || fallback;
}

// Same name twice would replace the older photo, so add a short unique tail.
function uniquePublicId(filename) {
  return `${safePublicId(filename)}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

module.exports = { safePublicId, uniquePublicId };
