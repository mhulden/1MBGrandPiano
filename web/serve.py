#!/usr/bin/env python3
"""Serve the browser player.

    python3 serve.py --https      # for a browser on another machine
    python3 serve.py              # for a browser on this one (http://localhost:8000)

Browsers only allow MIDI input and Opus decoding on localhost or https, so from
another machine use --https and accept the warning about the self-signed
certificate.
"""
import argparse
import functools
import http.server
import os
import socket
import ssl
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
# not under HERE: everything there can be downloaded, and the private key must not be
CERT_DIR = os.path.expanduser('~/.cache/pmod-player')


def addresses():
    """This machine's IPv4 addresses, the one facing the network first."""
    found = []
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(('192.0.2.1', 9))     # sends nothing, only picks a route
            found.append(s.getsockname()[0])
        except OSError:
            pass
    try:
        for ip in subprocess.run(['hostname', '-I'], capture_output=True, text=True).stdout.split():
            if ':' not in ip and ip not in found:
                found.append(ip)
    except OSError:
        pass
    return found


def ensure_cert():
    cert, key = os.path.join(CERT_DIR, 'cert.pem'), os.path.join(CERT_DIR, 'key.pem')
    if not (os.path.exists(cert) and os.path.exists(key)):
        os.makedirs(CERT_DIR, mode=0o700, exist_ok=True)
        host = socket.gethostname()
        names = [f'DNS:{host}', 'DNS:localhost', 'IP:127.0.0.1'] + [f'IP:{ip}' for ip in addresses()]
        subprocess.run([
            'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '825',
            '-keyout', key, '-out', cert, '-subj', f'/CN={host}',
            '-addext', 'subjectAltName=' + ','.join(names),
        ], check=True, capture_output=True)
    return cert, key


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')   # pick up edits and new models on reload
        super().end_headers()


def main():
    ap = argparse.ArgumentParser(description='Serve the browser player.')
    ap.add_argument('--https', action='store_true', help='serve over HTTPS with a self-signed certificate')
    ap.add_argument('--port', type=int, help='port (default 8000, or 8443 with --https)')
    ap.add_argument('--bind', default='0.0.0.0', help='address to listen on (default: all)')
    args = ap.parse_args()
    port = args.port or (8443 if args.https else 8000)

    if not os.path.exists(os.path.join(HERE, 'splendid.pmod')):
        print('note: no splendid.pmod here; run `make web`, or choose a model file in the page')

    httpd = http.server.ThreadingHTTPServer((args.bind, port), functools.partial(Handler, directory=HERE))
    scheme = 'http'
    if args.https:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(*ensure_cert())
        # handshake in the request's own thread, so one slow client cannot hold up the rest
        httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True, do_handshake_on_connect=False)
        scheme = 'https'

    if args.bind == '0.0.0.0':
        hosts = [socket.gethostname()] + addresses() if args.https else ['localhost']
    else:
        hosts = [args.bind]
    print(f'Serving {HERE} (Ctrl-C to stop):')
    for host in hosts:
        print(f'  {scheme}://{host}:{port}/')
    if not args.https and args.bind != '127.0.0.1':
        print('From another machine the player needs --https.')
    print(end='', flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
