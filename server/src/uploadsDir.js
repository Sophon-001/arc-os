// Where uploaded files live (voice messages, member photos).
// Vercel serverless functions have a read-only filesystem except /tmp,
// and nothing on disk survives between invocations — so uploads there
// are ephemeral by design (see DEPLOY_VERCEL.md). The supplied member
// photos live in public/assets/ and are unaffected. On a long-running
// host (local / Railway / Render) uploads go to ./uploads/ as before.
const path = require('path');
const fs = require('fs');

const uploadsDir = process.env.VERCEL
  ? '/tmp/arc-os-uploads'
  : path.join(__dirname, '..', '..', 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

module.exports = { uploadsDir };
