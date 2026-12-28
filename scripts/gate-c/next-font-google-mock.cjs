/**
 * Gate C (ZCA R3) — TEST-ONLY offline answers for `next/font/google` during the harness build
 * (scripts/gate-c/build-app.sh sets NEXT_FONT_GOOGLE_MOCKED_RESPONSES to this file). Next.js 14's own test hook:
 * with it set, the CSS comes from this map and font files are synthetic buffers, so the build never reaches
 * fonts.googleapis.com / fonts.gstatic.com. Only the fonts' bytes differ from a real build; nothing here touches
 * identity, data or rendering logic.
 */
"use strict";
const face = (family, weight, slug) =>
  `/* latin */\n@font-face {\n  font-family: '${family}';\n  font-style: normal;\n  font-weight: ${weight};\n  font-display: swap;\n` +
  `  src: url(https://fonts.gstatic.com/s/${slug}/gatec-offline-mock.woff2) format('woff2');\n` +
  `  unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;\n}\n`;
module.exports = {
  "https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@100..900&display=swap": face("Hanken Grotesk", "100 900", "hankengrotesk"),
  "https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@100..800&display=swap": face("JetBrains Mono", "100 800", "jetbrainsmono"),
};
