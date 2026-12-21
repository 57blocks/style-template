package com.example.platform;

import com.example.platform.repository.LockRepository;
import com.example.platform.repository.LockRepository.LockNotHeldException;
import java.sql.Connection;
import java.sql.SQLException;
import javax.sql.DataSource;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

/**
 * Runs a scheduled job's work under its Postgres advisory lock. A scheduled job runs its work
 * through it, so runs of the same job never overlap, across instances as well as within one.
 */
public final class SingleFlight {
    /** A job's work; it gets a client bound to the connection that holds the lock. */
    @FunctionalInterface
    public interface Work {
        void run(JdbcClient jdbc);
    }

    /** Releases the lock when the work is done; try-with-resources keeps the work's own error. */
    @FunctionalInterface
    private interface Release extends AutoCloseable {
        @Override
        void close();
    }

    private SingleFlight() {}

    /**
     * Runs work when lock {@code lockId} is free and returns true; returns false without running
     * it when another session holds the lock. The lock is a session lock, so the lock, the work and
     * the unlock all run on one pinned connection in autocommit mode.
     */
    public static boolean run(DataSource dataSource, long lockId, Work work) {
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(true);
            JdbcClient jdbc = JdbcClient.create(new SingleConnectionDataSource(connection, true));
            LockRepository locks = new LockRepository(jdbc);
            if (!locks.tryLock(lockId)) {
                return false;
            }
            try (Release release = () -> unlockOrDiscard(connection, locks, lockId)) {
                work.run(jdbc);
            }
            return true;
        } catch (SQLException e) {
            throw new IllegalStateException("single-flight lock " + lockId + ": database connection failed", e);
        }
    }

    /**
     * Unlocks on the connection that holds the lock, even after an error. When the unlock fails,
     * the connection is aborted instead of going back to the pool: ending the session is the one
     * sure way to drop its lock, which would otherwise make every later run skip.
     */
    private static void unlockOrDiscard(Connection connection, LockRepository locks, long lockId) {
        try {
            locks.unlock(lockId);
        } catch (DataAccessException | LockNotHeldException e) {
            try {
                connection.abort(Runnable::run);
            } catch (SQLException abortFailure) {
                e.addSuppressed(abortFailure);
            }
            throw e;
        }
    }
}
