# OTLP messages

Subset of [opentelemetry-proto](https://github.com/open-telemetry/opentelemetry-proto) v1.3.2 (Apache-2.0), the version pinned by `contracts/otlp-profile.yaml`, plus `google.rpc.Status`. Field names, numbers and types are the upstream ones. Fields the platform does not store are left out; protobuf decoding skips unknown fields, so leaving a field out never breaks decoding. Never renumber or retype a field here. See ADR-PL-003.
