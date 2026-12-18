package com.example.jobs;

import com.example.order.repository.OrderContract;
import com.example.order.repository.OrderRepository;
import java.time.Duration;
import org.junit.jupiter.api.Test;

class ExpireIdempotencyKeysTest {
    private final OrderContract.Counted db = OrderContract.open();

    @Test
    void expireIdempotencyKeysIsSingleFlight() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertSingleFlight("expire-idempotency-keys", db.dataSource, ExpireIdempotencyKeys.LOCK,
                () -> {
                    new OrderRepository(db.jdbc).create("alice", "job-old", "fingerprint", 1);
                    db.jdbc.sql("UPDATE orders SET created_at = now() - interval '25 hours' WHERE idempotency_key = 'job-old'")
                            .update();
                },
                () -> db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = 'job-old'")
                        .query(Integer.class).single(),
                () -> ExpireIdempotencyKeys.run(db.dataSource, Duration.ofHours(24), 1000).ran());
    }
}
