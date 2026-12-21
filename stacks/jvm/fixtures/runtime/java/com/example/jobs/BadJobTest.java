package com.example.jobs;

import com.example.order.repository.OrderContract;
import java.sql.Connection;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

/**
 * Runs the single-flight contract against two broken jobs: one with no advisory lock (every
 * instance runs it at once), one that never unlocks (every later run skips). Both must FAIL with
 * BE-015. The leaking one keeps its connection open, as a pool would.
 */
class BadJobTest {
    private final OrderContract.Counted db = OrderContract.open();
    private Connection leaked;

    private static void work(JdbcClient jdbc) {
        jdbc.sql("DELETE FROM orders WHERE owner_id = :owner").param("owner", OrderContract.PROBE_OWNER).update();
    }

    @Test
    void badJobWithoutLock() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertSingleFlight(OrderContract.PROBE_JOB, db.dataSource, OrderContract.PROBE_LOCK,
                () -> OrderContract.seedProbe(db.jdbc), () -> OrderContract.probePending(db.jdbc), () -> {
                    work(db.jdbc);
                    return true;
                });
    }

    @Test
    void badJobLeaksLock() throws Exception {
        OrderContract.reset(db.jdbc);
        try {
            OrderContract.assertSingleFlight(OrderContract.PROBE_JOB, db.dataSource, OrderContract.PROBE_LOCK,
                    () -> OrderContract.seedProbe(db.jdbc), () -> OrderContract.probePending(db.jdbc), () -> {
                        try {
                            Connection c = db.dataSource.getConnection();
                            JdbcClient jdbc = JdbcClient.create(new SingleConnectionDataSource(c, true));
                            boolean got = jdbc.sql("SELECT pg_try_advisory_lock(:id)")
                                    .param("id", OrderContract.PROBE_LOCK).query(Boolean.class).single();
                            if (!got) {
                                c.close();
                                return false;
                            }
                            work(jdbc);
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
