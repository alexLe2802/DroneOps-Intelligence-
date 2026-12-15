"""Bootstrap browser-only Firebase settings from the live Cloudflare login page."""
import os
import re
import subprocess
from pathlib import Path

fields = {
    'apiKey': 'API_KEY',
    'authDomain': 'AUTH_DOMAIN',
    'projectId': 'PROJECT_ID',
    'appId': 'APP_ID',
    'messagingSenderId': 'MESSAGING_SENDER_ID',
    'storageBucket': 'STORAGE_BUCKET',
}


def fetch(path):
    return subprocess.check_output([
        'curl', '-fsS', '--max-time', '20', 'https://droneops.click' + path
    ], text=True)


def load():
    files = sorted(set(re.findall(r'[\w-]{8}\.js\b', fetch('/login'))))
    for filename in files[:40]:
        text = fetch('/_next/static/chunks/' + filename)
        index = text.find('Firebase web configuration is missing')
        if index < 0:
            continue
        config = text[max(0, index - 650):index]
        values = dict(re.findall(r'\b(\w+):[`"]([A-Za-z0-9._:-]+)[`"]', config))
        if values.get('projectId') != 'droneops-intelligence' or not all(values.get(k) for k in fields):
            continue
        return ''.join(f'NEXT_PUBLIC_FIREBASE_{suffix}={values[key]}\n' for key, suffix in fields.items())
    raise SystemExit('Verify Cloudflare public Firebase bindings manually. No file written.')


if __name__ == '__main__':
    os.umask(0o077)
    directory = Path.home() / '.config' / 'droneops-aitalab'
    directory.mkdir(parents=True, exist_ok=True)
    data = load()
    with (directory / 'firebase.public.env').open('x') as destination:
        destination.write(data)
    print('Configured six public Firebase browser fields.')
