package com.example.platform;

import static org.junit.jupiter.api.Assertions.assertThrows;

import com.example.order.repository.OrderContract;
import com.example.platform.repository.LockRepository.LockNotHeldException;
import org.junit.jupiter.api.Test;

/** Runs a test-only job through SingleFlight: its work deletes one marker order. */
class SingleFlightTest {
    private final OrderContract.Counted db = OrderContract.open();

    @Test
    void probeJobIsSingleFlight() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertSingleFlight(
                OrderContract.PROBE_JOB,
                db.dataSource,
                OrderContract.PROBE_LOCK,
                () -> OrderContract.seedProbe(db.jdbc),
                () -> OrderContract.probePending(db.jdbc),
                () -> SingleFlight.run(
                        db.dataSource,
                        OrderContract.PROBE_LOCK,
                        jdbc -> jdbc.sql("DELETE FROM orders WHERE owner_id = :owner")
                                .param("owner", OrderContract.PROBE_OWNER)
                                .update()));
    }

    /** Work that releases the lock itself leaves the final unlock nothing to release: an error, not a skip. */
    @Test
    void unlockOfALockNoLongerHeldFails() {
        assertThrows(
                LockNotHeldException.class,
                () -> SingleFlight.run(
                        db.dataSource,
                        OrderContract.PROBE_LOCK,
                        jdbc -> jdbc.sql("SELECT pg_advisory_unlock(:id)")
                                .param("id", OrderContract.PROBE_LOCK)
                                .query(Boolean.class)
                                .single()));
    }
}
