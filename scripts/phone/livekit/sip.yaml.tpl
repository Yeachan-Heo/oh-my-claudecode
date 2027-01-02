# LiveKit SIP bridge config template. Setup renders it to sip.yaml next to compose.yaml.
sip_port: 5060
# Listen on the announced port for UDP and TCP; the trunk uses TCP.
sip_port_listen: 5060
rtp_port: 10000-10500
use_external_ip: true
api_key: "{{API_KEY}}"
api_secret: "{{API_SECRET}}"
ws_url: ws://127.0.0.1:7880
redis:
  address: 127.0.0.1:6379
  password: "{{REDIS_PASSWORD}}"
logging:
  level: info
