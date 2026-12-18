package com.example.payment.web;

import com.example.order.repository.OrderContract;
import com.example.payment.repository.PaymentRepository;
import com.example.payment.service.PaymentService;
import com.example.web.WebConfig;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * recordPayment with a plain INSERT that answers a duplicate payment_ref with 409: a retried report
 * of a recorded payment is told it failed. BE-023 must catch it.
 */
class BadPaymentsTest {
    private final OrderContract.Counted db = OrderContract.open();

    /** Inserts without ON CONFLICT; a duplicate becomes the conflict the controller answers with 409. */
    static final class PlainInsert extends PaymentRepository {
        private final JdbcClient jdbc;

        PlainInsert(DataSource ds) {
            super(ds);
            this.jdbc = JdbcClient.create(ds);
        }

        @Override
        public Recorded record(String paymentRef, long orderId, long amount) {
            try {
                long id = jdbc.sql("INSERT INTO payments (payment_ref, order_id, amount) VALUES (:r, :o, :a) RETURNING id")
                        .param("r", paymentRef)
                        .param("o", orderId)
                        .param("a", amount)
                        .query(Long.class)
                        .single();
                return new Recorded(new Payment(id, paymentRef, orderId, amount), true);
            } catch (DuplicateKeyException e) {
                throw new PaymentService.PaymentConflictException();
            }
        }
    }

    @Test
    void badPaymentsDuplicateIsConflict() {
        OrderContract.reset(db.jdbc);
        long orderId = db.jdbc.sql("INSERT INTO orders (status, owner_id) VALUES ('new', 'alice') RETURNING id").query(Long.class).single();
        MockMvc mvc = MockMvcBuilders.standaloneSetup(new PaymentController(new PaymentService(new PlainInsert(db.dataSource))))
                .addInterceptors(WebConfig.interceptors())
                .build();
        OrderContract.assertNaturalKeyDedup("recordPayment", OrderContract.sendPayment(mvc, orderId), OrderContract.storedPayments(db.jdbc));
    }
}
