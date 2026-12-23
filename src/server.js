'use strict';
const { createApp, seed, startBackground } = require('./app');

const PORT = Number(process.env.PORT) || 3000;

async function main() {
  await seed();
  startBackground();
  const app = createApp();
  app.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`Tomato Live listening on http://localhost:${PORT} (EVAL_ENABLED=${process.env.EVAL_ENABLED !== 'false'})`);
  });
}

main().catch((e) => { console.error(e); process.exit(1); });
