const { formatPublishDate } = require('../lib/transcript-parser.js');

const now = new Date('2026-11-05T12:00:00Z');
const options = { year: 'numeric', month: 'long', day: 'numeric' };
process.stdout.write(JSON.stringify({
  dateOnly: formatPublishDate('2026-11-06', now),
  slash: formatPublishDate('11/06/2026', now),
  instant: new Date('2026-11-06T00:00:00Z').toLocaleDateString('en-US', options)
}));
