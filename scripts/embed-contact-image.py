"""Собирает assets/contact.jpg и src/contact-image.mjs из исходной картинки.

Запуск: python scripts/embed-contact-image.py <исходник> [качество JPEG]
"""
from __future__ import annotations

import base64
import io
import os
import sys

from PIL import Image


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit('Укажите путь к исходной картинке')
    source = sys.argv[1]
    quality = int(sys.argv[2]) if len(sys.argv) > 2 else 86
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

    image = Image.open(source).convert('RGB')
    buffer = io.BytesIO()
    image.save(buffer, 'JPEG', quality=quality, optimize=True, progressive=True)
    data = buffer.getvalue()

    assets_dir = os.path.join(root, 'assets')
    os.makedirs(assets_dir, exist_ok=True)
    with open(os.path.join(assets_dir, 'contact.jpg'), 'wb') as file:
        file.write(data)

    encoded = base64.b64encode(data).decode('ascii')
    chunks = [encoded[i:i + 100] for i in range(0, len(encoded), 100)]
    module_path = os.path.join(root, 'src', 'contact-image.mjs')
    lines = [
        '/** Картинка-сопровождение для команды «Написать нам». JPEG зашит в бандл: воркер не зависит от внешнего хостинга и R2. */',
        "export const CONTACT_IMAGE_MIME = 'image/jpeg'",
        "export const CONTACT_IMAGE_FILENAME = 'contact.jpg'",
        'const BASE64 = [',
        *[f"  '{chunk}'," for chunk in chunks],
        "].join('')",
        '',
        'export function contactImageBytes() {',
        '  const binary = atob(BASE64)',
        '  const bytes = new Uint8Array(binary.length)',
        '  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)',
        '  return bytes',
        '}',
        '',
    ]
    with open(module_path, 'w', encoding='utf-8', newline='\n') as file:
        file.write('\n'.join(lines))
    print(f'image: {image.width}x{image.height}; jpeg: {len(data)} bytes; base64: {len(encoded)} chars')


if __name__ == '__main__':
    main()
