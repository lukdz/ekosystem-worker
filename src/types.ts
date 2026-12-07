export interface Env {
  EKOSYSTEM_CACHE: KVNamespace;
  COLD_MISS_IP_LIMITER?: RateLimit;
  COLD_MISS_GLOBAL_LIMITER?: RateLimit;
  STREET_NUMBERS_IP_LIMITER?: RateLimit;
}
