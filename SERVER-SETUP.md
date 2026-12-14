# New server — Ubuntu, as root

Fresh start: the seeder fills the database. Nothing is carried over from
the old server, which keeps running and keeps its data.

Paste each block in order.

---

## 1. Docker

```bash
apt-get update && apt-get upgrade -y
apt-get install -y ca-certificates curl git ufw
timedatectl set-timezone Asia/Riyadh

install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
docker compose version
```

## 2. Firewall

```bash
ufw allow OpenSSH && ufw --force enable
```

**Nothing else is opened.** The Cloudflare tunnel dials *out* to
Cloudflare and traffic comes back down that connection, so 80 and 443
never need to be reachable from the internet — the box has no open web
port to find. nginx, the API and Mongo all stay on loopback.

For the database from your laptop:
`ssh -L 27018:127.0.0.1:27018 root@NEW.IP`

## 3. Code

```bash
git clone https://github.com/Index09/nejm-hr.git /opt/hr
cd /opt/hr
git checkout mobile-backlog-round-2
```

> Push the branch first, or the clone has none of the Docker files.
> Not pushing? From your own machine instead:
> `rsync -avz --exclude node_modules --exclude .git --exclude uploads --exclude .env ./ root@NEW.IP:/opt/hr/`

## 4. Secrets

```bash
cd /opt/hr
cp .env.docker.example .env

sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')|" .env
sed -i "s|^MONGO_ROOT_PASSWORD=.*|MONGO_ROOT_PASSWORD=$(openssl rand -base64 24 | tr -d '\n/+=')|" .env
sed -i "s|^MONGO_APP_PASSWORD=.*|MONGO_APP_PASSWORD=$(openssl rand -base64 24 | tr -d '\n/+=')|" .env
sed -i "s|^PUBLIC_URL=.*|PUBLIC_URL=https://negm.cusmohub.store|" .env
sed -i "s|^SEED_ON_BOOT=.*|SEED_ON_BOOT=true|" .env
echo "TRUST_PROXY=1" >> .env
chmod 600 .env

grep -E '^(JWT_SECRET|MONGO_|PUBLIC_URL|SEED_ON_BOOT|TRUST_PROXY|DEFAULT_PASSWORD)' .env
```

### Change the seeded password first

The seeder gives all sixteen accounts the same password, and on a server
with a public domain those are working logins the moment it boots. The
line to change is already in `.env`:

```bash
sed -i "s|^DEFAULT_PASSWORD=.*|DEFAULT_PASSWORD=$(openssl rand -base64 12 | tr -d '\n/+=')|" .env
grep '^DEFAULT_PASSWORD' .env        # write this down — you sign in with it
```

Do it **before** step 6. After the seeder has run, the password is
already hashed into the rows and changing this line does nothing.

## 5. nginx (loopback only)

```bash
apt-get install -y nginx

cat > /etc/nginx/sites-available/najm <<'EOF'
server {
    # 127.0.0.1 ONLY — the tunnel reaches it from this same machine, so
    # there is nothing to gain by listening on the public interface and
    # a port to be scanned if you do.
    listen 127.0.0.1:8080;
    server_name negm.cusmohub.store;

    # default is 1m — attachments and base64 selfies would 413
    client_max_body_size 16m;
    # must stay under the 65s node holds a socket, or you get stray 502s
    keepalive_timeout 60s;

    location / {
        proxy_pass http://127.0.0.1:7000;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        # behind the tunnel the caller's address arrives in this header
        proxy_set_header X-Real-IP         $http_cf_connecting_ip;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 60s;
    }
}
EOF

ln -sf /etc/nginx/sites-available/najm /etc/nginx/sites-enabled/najm
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
```

No certbot. Cloudflare terminates TLS at its edge, so there is no
certificate on this box to obtain or renew.

## 5b. The tunnel

```bash
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg \
  -o /usr/share/keyrings/cloudflare-main.gpg
echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
  > /etc/apt/sources.list.d/cloudflared.list
apt-get update && apt-get install -y cloudflared

cloudflared tunnel login          # opens a URL — authorise the domain
cloudflared tunnel create najm-hr
cloudflared tunnel list           # note the tunnel's UUID
```

```bash
mkdir -p /etc/cloudflared
cat > /etc/cloudflared/config.yml <<'EOF'
tunnel: najm-hr
credentials-file: /root/.cloudflared/TUNNEL-UUID.json

ingress:
  - hostname: negm.cusmohub.store
    service: http://127.0.0.1:8080
    originRequest:
      # UNDER nginx's 60s, which is under node's 65s. Each hop must be
      # less patient than the one behind it, or the outer one reuses a
      # socket as the inner one closes it — 502s nobody can reproduce.
      keepAliveTimeout: 30s
      connectTimeout: 30s
  - service: http_status:404
EOF
```

Put the real UUID in `credentials-file`, then route the hostname and
run it as a service:

```bash
cloudflared tunnel route dns najm-hr negm.cusmohub.store
cloudflared service install
systemctl enable --now cloudflared
systemctl status cloudflared --no-pager
```

In the Cloudflare dashboard the DNS record for `negm.cusmohub.store`
should now be a proxied CNAME to `<uuid>.cfargotunnel.com`, created for
you by that `route dns` command.

### One setting to change in .env

Two proxies now sit in front of the API — cloudflared and nginx — so it
has to skip two hops to find the real caller, not one:

```bash
cd /opt/hr
sed -i "s|^TRUST_PROXY=.*|TRUST_PROXY=2|" .env
```

## 6. Start it

```bash
cd /opt/hr
docker compose up -d --build
docker compose logs -f seed      # watch it fill the database, then Ctrl-C
docker compose ps
```

The seeder runs once and puts in 16 users, 5 sites, 4 shifts, 7 roles,
7 rental workers, 16 safety items and the approval chains. It then
**refuses to run again** on a database that has users in it, so leaving
`SEED_ON_BOOT=true` cannot overwrite your work later.

```bash
curl -s localhost:7000/api/v1/health
curl -s https://negm.cusmohub.store/api/v1/health
```

## 7. Sign in

```bash
cd /opt/hr && . ./.env
curl -s -X POST https://negm.cusmohub.store/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d "{\"identifier\":\"owner@najm.sa\",\"password\":\"$DEFAULT_PASSWORD\"}"
```

| who | identifier | sees |
|---|---|---|
| owner | `owner@najm.sa` | everything |
| project manager | `s.harbi@najm.sa` | his sites |
| HR | `r.anazi@najm.sa` | people, leaves, documents |
| finance | `t.mutairi@najm.sa` | payroll and costs |

Change the owner's password from the dashboard once you are in, and
delete or deactivate the demo staff you do not need.

## 8. Finish

```bash
cd /opt/hr
docker compose exec api node scripts/set-audit-retention.js
```

Then upload one document through the dashboard and open its `file.url`.
It loads → `PUBLIC_URL` is right. It says `localhost` → `PUBLIC_URL` is
not set; fix `.env` and `docker compose up -d api`.

---

## Day to day

```bash
cd /opt/hr
docker compose logs -f api
docker compose exec api pm2 status
docker compose up -d --build api      # deploy a new version
```

Backup — uploaded files are **not** in the database dump, so both:

```bash
cd /opt/hr && set -a && . ./.env && set +a && mkdir -p /root/backups
docker compose exec -T mongo mongodump -u "$MONGO_ROOT_USERNAME" -p "$MONGO_ROOT_PASSWORD" \
  --authenticationDatabase admin --db najm_hr --archive=/tmp/b.gz --gzip
docker compose cp mongo:/tmp/b.gz /root/backups/db-$(date +%F).gz
docker run --rm -v hr_uploads:/src -v /root/backups:/out alpine \
  tar czf /out/uploads-$(date +%F).tgz -C /src .
```

## Reaching the database from your own machine

### The tunnel — nothing to open, nothing to maintain

```bash
ssh -L 27018:127.0.0.1:27018 root@YOUR.SERVER.IP
```

Leave that running and point Compass at **127.0.0.1:27018**, not the
server's address. ssh carries it across; Mongo sees a local connection.

### Opening the port instead

If you would rather connect straight to the server's IP, two things have
to change together. Doing the first without the second puts an
unauthenticated-looking MongoDB on the public internet, and scanners find
those within hours — the usual outcome is every collection replaced by a
ransom note.

**1. Publish it:**

```bash
cd ~/hr
sed -i "s|^MONGO_BIND=.*|MONGO_BIND=0.0.0.0|" .env
docker compose up -d mongo
docker compose ps        # should now read 0.0.0.0:27018->27017
```

**2. Let only your own address in.** ufw cannot do this — docker's rules
run before it, so a ufw DENY changes nothing while the port stays open.
The rule has to go in docker's own chain:

```bash
MY_IP=203.0.113.9          # your actual address — check at whatismyip
iptables -I DOCKER-USER -p tcp --dport 27017 ! -s "$MY_IP" -j DROP
apt-get install -y iptables-persistent      # keeps it across reboots
netfilter-persistent save
```

Check it from somewhere else — a phone off wifi will do — that
`YOUR.SERVER.IP:27018` does not answer.

Then this string works from your machine:

```
mongodb://najm_app:<password>@YOUR.SERVER.IP:27018/najm_hr?authSource=najm_hr
```

Note the port is **27018** here, not 27017.

**If your home address is dynamic** — most are — that rule stops working
the moment your ISP changes it, and you will be locked out until you ssh
in and update it. That is the practical reason to prefer the tunnel: it
works from anywhere, needs no rule, and leaves nothing exposed.

To undo it all:

```bash
cd ~/hr && sed -i "s|^MONGO_BIND=.*|MONGO_BIND=127.0.0.1|" .env && docker compose up -d mongo
iptables -D DOCKER-USER -p tcp --dport 27017 ! -s "$MY_IP" -j DROP && netfilter-persistent save
```

## If you want the old data after all

Nothing here prevents it later — the old server still has everything.
Restoring over the seeded rows is a `mongodump` there and a
`mongorestore --drop` here, plus copying its `uploads/` into the
`hr_uploads` volume. Ask and I will write it out.
