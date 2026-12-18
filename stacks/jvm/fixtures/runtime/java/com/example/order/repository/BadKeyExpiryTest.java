package com.example.order.repository;

import java.time.Duration;
import org.junit.jupiter.api.Test;

/**
 * Runs the expiry contract against a cleanup job with its comparison the wrong way round
 * (created_at > now() - ttl): it releases live keys and keeps expired ones. Must FAIL with BE-014.
 */
class BadKeyExpiryTest {
    private final OrderContract.Counted db = OrderContract.open();
    private final OrderRepository repo = new OrderRepository(db.jdbc);

    @Test
    void badKeyExpiryComparisonReversed() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertKeyExpiry("createOrder", Duration.ofHours(24), new OrderContract.Expiry() {
            @Override
            public String create(String key) {
                return String.valueOf(repo.create("alice", key, "fingerprint", 1));
            }

            @Override
            public void age(String key, Duration by) {
                db.jdbc.sql("UPDATE orders SET created_at = now() - make_interval(secs => :s) WHERE idempotency_key = :k")
                        .param("s", (double) by.toSeconds()).param("k", key).update();
            }

            @Override
            public void expire(Duration ttl) {
                db.jdbc.sql("UPDATE orders SET idempotency_scope = NULL, idempotency_key = NULL, idempotency_fingerprint = NULL"
                                + " WHERE idempotency_key IS NOT NULL AND created_at > now() - make_interval(secs => :s)")
                        .param("s", (double) ttl.toSeconds()).update();
            }

            @Override
            public int stored(String key) {
                return db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = :k")
                        .param("k", key).query(Integer.class).single();
            }
        });
    }
}
