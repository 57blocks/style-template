package com.example.payment.repository;

import java.util.Optional;
import javax.sql.DataSource;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** Records payments once per payment_ref (BE-023). */
@Repository
public class PaymentRepository {
    /** A row of the payments table. */
    public record Payment(long id, String paymentRef, long orderId, long amount) {}

    /** The payment names an order that doesn't exist (payments_order_id_fkey). */
    public static final class OrderMissingException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    /** A payment and whether this call created it. */
    public record Recorded(Payment payment, boolean created) {}

    private final JdbcClient jdbc;

    public PaymentRepository(DataSource dataSource) {
        this.jdbc = JdbcClient.create(dataSource);
    }

    /**
     * Inserts the payment unless its payment_ref is recorded, in one statement that can't race (ON
     * CONFLICT on the unique payment_ref), and returns the stored payment. An existing row is
     * returned as it is: the caller compares it.
     */
    public Recorded record(String paymentRef, long orderId, long amount) {
        Optional<Long> id;
        try {
            id = jdbc.sql("INSERT INTO payments (payment_ref, order_id, amount) VALUES (:ref, :orderId, :amount)"
                            + " ON CONFLICT (payment_ref) DO NOTHING RETURNING id")
                    .param("ref", paymentRef)
                    .param("orderId", orderId)
                    .param("amount", amount)
                    .query(Long.class)
                    .optional();
        } catch (DataIntegrityViolationException e) {
            throw new OrderMissingException();
        }
        if (id.isPresent()) {
            return new Recorded(new Payment(id.get(), paymentRef, orderId, amount), true);
        }
        Payment stored = jdbc.sql("SELECT id, payment_ref, order_id, amount FROM payments WHERE payment_ref = :ref")
                .param("ref", paymentRef)
                .query(Payment.class)
                .single();
        return new Recorded(stored, false);
    }
}
