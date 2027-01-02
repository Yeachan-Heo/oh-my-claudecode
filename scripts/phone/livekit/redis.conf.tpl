# Redis config template. Setup renders it to redis.conf next to compose.yaml.
# Loopback only; the password lives in this file, not in command arguments.
bind 127.0.0.1
port 6379
protected-mode yes
requirepass "{{REDIS_PASSWORD}}"
dir /data
appendonly yes
appendfsync everysec
save 900 1
save 300 10
save 60 10000
