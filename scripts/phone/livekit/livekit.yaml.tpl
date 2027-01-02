# LiveKit server config template. Setup renders it to livekit.yaml next to compose.yaml.
port: 7880
# The API listens on loopback only: the SIP service and the agent run on this computer.
bind_addresses:
  - 127.0.0.1
rtc:
  tcp_port: 7881
  port_range_start: 50000
  port_range_end: 50100
  use_external_ip: true
redis:
  address: 127.0.0.1:6379
  password: "{{REDIS_PASSWORD}}"
keys:
  "{{API_KEY}}": "{{API_SECRET}}"
