#!/usr/bin/env python3
"""One-shot Cloudflare Tunnel setup for the Auto-Send-Wa dashboard.

Run on the VPS as root:

    python3 scripts/setup-cloudflare-tunnel.py

It asks for two things only:
  1. the hostname for the dashboard, e.g. wa.example.com
     (the domain must already be on Cloudflare)
  2. a Cloudflare API token with these permissions:
       Account > Cloudflare Tunnel > Edit
       Zone    > DNS               > Edit
       Zone    > Zone              > Read
     Create one at https://dash.cloudflare.com/profile/api-tokens

Then it does everything else: creates (or reuses) a tunnel named
"auto-send-wa", points the hostname at http://localhost:3100, creates the
DNS record, installs cloudflared, and registers it as a systemd service
so the tunnel survives reboots. Other projects on the VPS are untouched.
"""

import argparse
import getpass
import json
import os
import platform
import subprocess
import sys
import time
import urllib.error
import urllib.request

API = "https://api.cloudflare.com/client/v4"
TUNNEL_NAME = "auto-send-wa"
SERVICE_NAME = "cloudflared-auto-send-wa"
ENV_FILE = "/etc/cloudflared-auto-send-wa.env"
UNIT_FILE = f"/etc/systemd/system/{SERVICE_NAME}.service"
BINARY = "/usr/local/bin/cloudflared"


def fail(message):
    print(f"\n❌ {message}", file=sys.stderr)
    sys.exit(1)


class Cloudflare:
    def __init__(self, token):
        self.token = token

    def call(self, method, path, body=None):
        request = urllib.request.Request(
            API + path,
            method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = json.loads(response.read())
        except urllib.error.HTTPError as error:
            try:
                payload = json.loads(error.read())
            except Exception:
                fail(f"Cloudflare API {method} {path} gagal: HTTP {error.code}")
        if not payload.get("success"):
            errors = "; ".join(
                f"{e.get('code')}: {e.get('message')}" for e in payload.get("errors", [])
            )
            fail(f"Cloudflare API {method} {path} gagal: {errors or 'unknown error'}")
        return payload.get("result")


def find_zone(cf, hostname):
    zones = cf.call("GET", "/zones?per_page=100") or []
    matches = [z for z in zones if hostname == z["name"] or hostname.endswith("." + z["name"])]
    if not matches:
        fail(
            f"Domain untuk '{hostname}' tidak ketemu di akun Cloudflare ini. "
            "Pastikan domainnya sudah ditambahkan ke Cloudflare dan API token "
            "punya izin Zone > Zone > Read untuk domain itu."
        )
    # Longest match wins (subdomain zones beat the parent zone).
    return max(matches, key=lambda z: len(z["name"]))


def find_or_create_tunnel(cf, account_id):
    tunnels = cf.call(
        "GET", f"/accounts/{account_id}/cfd_tunnel?name={TUNNEL_NAME}&is_deleted=false"
    ) or []
    for tunnel in tunnels:
        if tunnel.get("name") == TUNNEL_NAME:
            print(f"♻️  Tunnel '{TUNNEL_NAME}' sudah ada, dipakai lagi.")
            return tunnel["id"]
    tunnel = cf.call(
        "POST",
        f"/accounts/{account_id}/cfd_tunnel",
        {"name": TUNNEL_NAME, "config_src": "cloudflare"},
    )
    print(f"✅ Tunnel '{TUNNEL_NAME}' dibuat.")
    return tunnel["id"]


def configure_ingress(cf, account_id, tunnel_id, hostname, port):
    cf.call(
        "PUT",
        f"/accounts/{account_id}/cfd_tunnel/{tunnel_id}/configurations",
        {
            "config": {
                "ingress": [
                    {"hostname": hostname, "service": f"http://localhost:{port}"},
                    {"service": "http_status:404"},
                ]
            }
        },
    )
    print(f"✅ Routing: https://{hostname} → http://localhost:{port}")


def upsert_dns(cf, zone_id, hostname, tunnel_id):
    target = f"{tunnel_id}.cfargotunnel.com"
    records = cf.call(
        "GET", f"/zones/{zone_id}/dns_records?type=CNAME&name={hostname}"
    ) or []
    body = {"type": "CNAME", "name": hostname, "content": target, "proxied": True, "ttl": 1}
    if records:
        cf.call("PUT", f"/zones/{zone_id}/dns_records/{records[0]['id']}", body)
        print(f"♻️  DNS {hostname} diperbarui → {target}")
    else:
        cf.call("POST", f"/zones/{zone_id}/dns_records", body)
        print(f"✅ DNS {hostname} dibuat → {target}")


def install_cloudflared():
    if os.path.exists(BINARY):
        print("♻️  cloudflared sudah terpasang.")
        return
    arch = {"x86_64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine())
    if not arch:
        fail(f"Arsitektur {platform.machine()} tidak dikenal, pasang cloudflared manual dulu.")
    url = (
        "https://github.com/cloudflare/cloudflared/releases/latest/download/"
        f"cloudflared-linux-{arch}"
    )
    print("⬇️  Mengunduh cloudflared…")
    urllib.request.urlretrieve(url, BINARY)
    os.chmod(BINARY, 0o755)
    print("✅ cloudflared terpasang di " + BINARY)


def install_service(token):
    with open(ENV_FILE, "w") as handle:
        handle.write(f"TUNNEL_TOKEN={token}\n")
    os.chmod(ENV_FILE, 0o600)
    with open(UNIT_FILE, "w") as handle:
        handle.write(
            "[Unit]\n"
            "Description=Cloudflare Tunnel for Auto-Send-Wa dashboard\n"
            "After=network-online.target\n"
            "Wants=network-online.target\n\n"
            "[Service]\n"
            f"EnvironmentFile={ENV_FILE}\n"
            f"ExecStart={BINARY} tunnel --no-autoupdate run --token ${{TUNNEL_TOKEN}}\n"
            "Restart=always\n"
            "RestartSec=5\n\n"
            "[Install]\n"
            "WantedBy=multi-user.target\n"
        )
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "enable", "--now", SERVICE_NAME], check=True)
    subprocess.run(["systemctl", "restart", SERVICE_NAME], check=True)
    print(f"✅ Service {SERVICE_NAME} aktif dan nyala otomatis saat reboot.")


def verify(hostname, port):
    try:
        with urllib.request.urlopen(f"http://localhost:{port}", timeout=5) as response:
            print(f"✅ Dashboard lokal merespons di port {port} (HTTP {response.status}).")
    except Exception as error:
        print(f"⚠️  Dashboard lokal di port {port} belum merespons: {error}")
        print("   Tunnel tetap terpasang; cek `pm2 logs auto-send-wa`.")
    for attempt in range(12):
        try:
            request = urllib.request.Request(
                f"https://{hostname}", headers={"User-Agent": "auto-send-wa-setup"}
            )
            with urllib.request.urlopen(request, timeout=10) as response:
                print(f"🎉 https://{hostname} hidup (HTTP {response.status}).")
                return
        except urllib.error.HTTPError as error:
            # Any HTTP answer means the tunnel + DNS path works end to end.
            print(f"🎉 https://{hostname} hidup (HTTP {error.code}).")
            return
        except Exception:
            time.sleep(5)
    print(f"⚠️  https://{hostname} belum menjawab setelah 60 detik.")
    print(f"   Cek log: journalctl -u {SERVICE_NAME} -n 30 --no-pager")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--hostname", help="hostname dashboard, mis. wa.example.com")
    parser.add_argument("--port", type=int, default=3100, help="port lokal dashboard (default 3100)")
    args = parser.parse_args()

    if os.geteuid() != 0:
        fail("Jalankan sebagai root (sudo python3 scripts/setup-cloudflare-tunnel.py).")

    hostname = (args.hostname or input("Hostname dashboard (mis. wa.domainlo.com): ")).strip().lower()
    if "." not in hostname or "://" in hostname or "/" in hostname:
        fail(f"Hostname '{hostname}' tidak valid. Isi nama host saja, tanpa https:// dan tanpa path.")

    token = os.environ.get("CF_API_TOKEN") or getpass.getpass(
        "Cloudflare API token (tidak ditampilkan): "
    ).strip()
    if not token:
        fail("API token kosong.")

    cf = Cloudflare(token)
    zone = find_zone(cf, hostname)
    account_id = zone["account"]["id"]
    print(f"✅ Domain {zone['name']} ketemu di Cloudflare.")

    tunnel_id = find_or_create_tunnel(cf, account_id)
    configure_ingress(cf, account_id, tunnel_id, hostname, args.port)
    upsert_dns(cf, zone["id"], hostname, tunnel_id)
    tunnel_token = cf.call("GET", f"/accounts/{account_id}/cfd_tunnel/{tunnel_id}/token")
    if not tunnel_token:
        fail("Cloudflare tidak mengembalikan token tunnel.")

    install_cloudflared()
    install_service(tunnel_token)
    verify(hostname, args.port)

    print("\nLangkah terakhir, sekali saja:")
    print(f"  1. Di .env Auto-Send-Wa set GOOGLE_REDIRECT_URI=https://{hostname}/auth/google/callback")
    print("  2. Daftarkan URI yang sama persis di Google Console > Authorized redirect URIs")
    print("  3. pm2 restart auto-send-wa --update-env")
    print(f"  4. Buka https://{hostname} dan login Google.")


if __name__ == "__main__":
    main()
