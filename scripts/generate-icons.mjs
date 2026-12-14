import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import pngToIco from 'png-to-ico';
import png2icons from 'png2icons';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(root, 'build');
const iconsDir = path.join(buildDir, 'icons');
const resourcesDir = path.join(root, 'resources');
const iconSvg = await fs.readFile(path.join(buildDir, 'icon.svg'));
const trayTemplateSvg = await fs.readFile(path.join(buildDir, 'trayTemplate.svg'));

await fs.mkdir(iconsDir, { recursive: true });
await fs.mkdir(resourcesDir, { recursive: true });

const sizes = [16, 24, 32, 48, 64, 128, 256, 512];
const pngBySize = new Map();
for (const size of sizes) {
  const buffer = await sharp(iconSvg, { density: 384 }).resize(size, size).png().toBuffer();
  pngBySize.set(size, buffer);
  await fs.writeFile(path.join(iconsDir, `${size}x${size}.png`), buffer);
}

const icon1024 = await sharp(iconSvg, { density: 384 }).resize(1024, 1024).png().toBuffer();
await fs.writeFile(path.join(buildDir, 'icon.png'), icon1024);
await sharp(iconSvg, { density: 384 }).resize(512, 512).png().toFile(path.join(resourcesDir, 'icon.png'));

const tray = await sharp(iconSvg, { density: 384 }).resize(32, 32).png().toBuffer();
await fs.writeFile(path.join(resourcesDir, 'tray.png'), tray);
const trayTemplate = await sharp(trayTemplateSvg, { density: 384 }).resize(32, 32).png().toBuffer();
await fs.writeFile(path.join(resourcesDir, 'trayTemplate.png'), trayTemplate);

const icoInputs = [16, 24, 32, 48, 64, 128, 256].map((size) => pngBySize.get(size)).filter(Boolean);
const ico = await pngToIco(icoInputs);
await fs.writeFile(path.join(buildDir, 'icon.ico'), ico);

const icns = png2icons.createICNS(icon1024, png2icons.BILINEAR, 0);
if (!icns) throw new Error('Failed to generate app icon.icns');
await fs.writeFile(path.join(buildDir, 'icon.icns'), icns);

console.log('Generated build/icon.{png,ico,icns}, build/icons/*, and resources/{icon,tray,trayTemplate}.png');
