// Regenerate the standalone social card SVG from the same vector art as the site.
import { readFileSync, writeFileSync } from 'node:fs';
const asset = name => new URL('../public/' + name, import.meta.url);
const art = readFileSync(asset('first-flick.svg'), 'utf8').replace('<svg ', '<svg x="610" y="88" ');
const logo = readFileSync(asset('logo.svg'), 'utf8').replace('<svg ', '<svg x="70" y="55" ');
writeFileSync(asset('og.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630">
  <rect width="1200" height="630" fill="#fbf8f3"/>
  ${art}
  ${logo}
  <g font-family="system-ui, sans-serif" font-weight="800" fill="#17151f">
    <text x="145" y="102" font-size="42" letter-spacing="-2">Flick</text>
    <g font-size="74" letter-spacing="-3">
      <text x="70" y="229">The social</text>
      <text x="70" y="304">payment layer</text>
      <text x="70" y="379" fill="#c7330f">for Gno.land.</text>
    </g>
    <g font-weight="500" font-size="28" letter-spacing="-.5" fill="#3a3546">
      <text x="73" y="450">Pay friends, tip creators and request</text>
      <text x="73" y="489">GNOT for your work.</text>
    </g>
    <path d="M75 556H1125" stroke="#e0d9cd" stroke-width="2"/>
    <text x="75" y="601" font-size="21" font-weight="600">Private links   ·   Discord   ·   Telegram</text>
    <text x="1125" y="601" text-anchor="end" font-size="20" font-weight="600">Send  ·  Receive  ·  Request</text>
  </g>
</svg>
`);
