package com.example.jobs;

import com.example.config.AppConfig;
import com.example.order.repository.OrderRepository;
import com.example.order.service.OrderService;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.util.logging.Logger;
import javax.sql.DataSource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

/**
 * The key cleanup job (BE-014), run once per invocation ({@code gradle runExpireIdempotencyKeys}).
 * A scheduler runs it (contracts/deploy/jobs.yaml). Each run takes a Postgres advisory lock first and skips
 * when another run holds it (BE-015).
 */
public final class ExpireIdempotencyKeys {
    private static final Logger LOG = Logger.getLogger(ExpireIdempotencyKeys.class.getName());

    /** lockId in contracts/deploy/jobs.yaml, shared by every stack. */
    public static final long LOCK = 4815162342L;

    /** Whether a run did the work, and how many keys it released. */
    public record Result(boolean ran, long released) {}

    private ExpireIdempotencyKeys() {}

    /**
     * The lock is a session lock, so the run pins one connection in autocommit mode: the lock,
     * every batch (each committing on its own) and the unlock all run on it.
     */
    public static Result run(DataSource dataSource, Duration ttl, int batch) {
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(true);
            JdbcClient jdbc = JdbcClient.create(new SingleConnectionDataSource(connection, true));
            boolean locked = jdbc.sql("SELECT pg_try_advisory_lock(:id)")
                    .param("id", LOCK)
                    .query(Boolean.class)
                    .single();
            if (!locked) {
                return new Result(false, 0);
            }
            try {
                return new Result(true, new OrderRepository(jdbc).expireIdempotencyKeys(ttl, batch));
            } finally {
                // Unlock on the same connection, even on error: a lock left on a pooled
                // connection would make every later run skip.
                jdbc.sql("SELECT pg_advisory_unlock(:id)")
                        .param("id", LOCK)
                        .query(Boolean.class)
                        .single();
            }
        } catch (SQLException e) {
            throw new IllegalStateException("expire-idempotency-keys: database connection failed", e);
        }
    }

    public static void main(String[] args) {
        Result result = run(
                new DriverManagerDataSource(AppConfig.load().databaseUrl()),
                OrderService.IDEMPOTENCY_TTL,
                OrderService.EXPIRE_BATCH_SIZE);
        LOG.info(() -> "expire-idempotency-keys done ran=" + result.ran() + " released=" + result.released());
    }
}
