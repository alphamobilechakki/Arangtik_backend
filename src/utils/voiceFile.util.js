const fs = require('fs');
const path = require('path');

/** Remove an uploaded voice file without allowing the URL to escape the voice directory. */
const deleteVoiceFileIfExists = (voiceUrl) => {
  if (!voiceUrl) return false;
  try {
    const pathname = new URL(String(voiceUrl), 'http://arangtik.local').pathname;
    if (!pathname.startsWith('/uploads/voice/')) return false;

    const filename = path.basename(pathname);
    if (!filename) return false;
    const voiceDir = path.resolve(process.cwd(), 'uploads/voice');
    const filePath = path.resolve(voiceDir, filename);
    if (path.dirname(filePath) !== voiceDir || !fs.existsSync(filePath)) return false;

    fs.unlinkSync(filePath);
    return true;
  } catch (fileErr) {
    console.warn('[Voice File Cleanup]: Could not remove voice file:', fileErr.message);
    return false;
  }
};

module.exports = { deleteVoiceFileIfExists };
