package com.example.jobs;

import com.example.order.repository.OrderContract;
import com.example.order.repository.OrderRepository;
import java.sql.Connection;
import java.time.Duration;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

/**
 * Runs the single-flight contract against two broken cleanup jobs: one with no advisory lock (every
 * instance runs it at once), one that never unlocks (every later run skips). Both must FAIL with
 * BE-015. The leaking one keeps its connection open, as a pool would.
 */
class BadJobTest {
    private final OrderContract.Counted db = OrderContract.open();
    private Connection leaked;

    private void seed() {
        new OrderRepository(db.jdbc).create("alice", "job-old", "fingerprint", 1);
        db.jdbc.sql("UPDATE orders SET created_at = now() - interval '25 hours' WHERE idempotency_key = 'job-old'").update();
    }

    private int pending() {
        return db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = 'job-old'").query(Integer.class).single();
    }

    @Test
    void badJobWithoutLock() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertSingleFlight("expire-idempotency-keys", db.dataSource, ExpireIdempotencyKeys.LOCK,
                this::seed, this::pending, () -> {
                    new OrderRepository(db.jdbc).expireIdempotencyKeys(Duration.ofHours(24), 1000);
                    return true;
                });
    }

    @Test
    void badJobLeaksLock() throws Exception {
        OrderContract.reset(db.jdbc);
        try {
            OrderContract.assertSingleFlight("expire-idempotency-keys", db.dataSource, ExpireIdempotencyKeys.LOCK,
                    this::seed, this::pending, () -> {
                        try {
                            Connection c = db.dataSource.getConnection();
                            JdbcClient jdbc = JdbcClient.create(new SingleConnectionDataSource(c, true));
                            boolean got = jdbc.sql("SELECT pg_try_advisory_lock(:id)")
                                    .param("id", ExpireIdempotencyKeys.LOCK).query(Boolean.class).single();
                            if (!got) {
                                c.close();
                                return false;
                            }
                            new OrderRepository(jdbc).expireIdempotencyKeys(Duration.ofHours(24), 1000);
                            leaked = c; // forgot pg_advisory_unlock; a pool would keep this session open
                            return true;
                        } catch (java.sql.SQLException e) {
                            throw new IllegalStateException(e);
                        }
                    });
        } finally {
            if (leaked != null) {
                leaked.close();
            }
        }
    }
}
