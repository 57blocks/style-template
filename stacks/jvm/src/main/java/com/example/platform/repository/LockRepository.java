package com.example.platform.repository;

import org.springframework.jdbc.core.simple.JdbcClient;

/**
 * Postgres session advisory locks. A session lock belongs to one connection, so build this on a
 * client bound to the connection that must hold the lock, and unlock on that same client.
 */
public class LockRepository {
    private final JdbcClient jdbc;

    public LockRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    /** Takes lock {@code lockId} without waiting; false when another session holds it. */
    public boolean tryLock(long lockId) {
        return jdbc.sql("SELECT pg_try_advisory_lock(:id)")
                .param("id", lockId)
                .query(Boolean.class)
                .single();
    }

    /** This session didn't hold the lock it was asked to release. */
    public static final class LockNotHeldException extends IllegalStateException {
        private static final long serialVersionUID = 1L;

        public LockNotHeldException(long lockId) {
            super("advisory lock " + lockId + " was not held by this session");
        }
    }

    /**
     * Releases lock {@code lockId} held by this connection's session; LockNotHeldException when
     * the session didn't hold it, since then some other session may.
     */
    public void unlock(long lockId) {
        boolean released = jdbc.sql("SELECT pg_advisory_unlock(:id)")
                .param("id", lockId)
                .query(Boolean.class)
                .single();
        if (!released) {
            throw new LockNotHeldException(lockId);
        }
    }
}
