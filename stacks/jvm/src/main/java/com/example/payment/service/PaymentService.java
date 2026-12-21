package com.example.payment.service;

import com.example.payment.repository.PaymentRepository;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;

/** Records payments the payment processor reports, once per paymentRef. */
@Service
public class PaymentService {
    /** A payment as the API returns it. */
    public record PaymentDto(long id, String paymentRef, long orderId, long amount) {}

    /** A payment and whether this call created it. */
    public record Recorded(PaymentDto payment, boolean created) {}

    /** The recordPayment request body. */
    public record RecordPayment(String paymentRef, Long orderId, Long amount) {}

    /** A malformed paymentRef, or a missing or non-positive orderId or amount. */
    public static final class InvalidPaymentException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    /** The payment names an order that doesn't exist. */
    public static final class PaymentOrderNotFoundException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    /** The paymentRef was already recorded with another order or amount. */
    public static final class PaymentConflictException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    private static final Pattern PAYMENT_REF = Pattern.compile("^[A-Za-z0-9_-]{1,64}$");

    private final PaymentRepository payments;

    public PaymentService(PaymentRepository payments) {
        this.payments = payments;
    }

    /**
     * Stores the payment once per paymentRef, its natural key: a repeat of the same report returns
     * the same payment; the ref with another order or amount is a conflict.
     */
    public Recorded record(RecordPayment req) {
        if (!isValid(req)) {
            throw new InvalidPaymentException();
        }
        PaymentRepository.Recorded recorded;
        try {
            recorded = payments.record(req.paymentRef(), req.orderId(), req.amount());
        } catch (PaymentRepository.OrderMissingException e) {
            throw new PaymentOrderNotFoundException();
        }
        var stored = recorded.payment();
        if (stored.orderId() != req.orderId() || stored.amount() != req.amount()) {
            throw new PaymentConflictException();
        }
        return new Recorded(
                new PaymentDto(stored.id(), stored.paymentRef(), stored.orderId(), stored.amount()),
                recorded.created());
    }

    private static boolean isValid(RecordPayment req) {
        boolean refOk = req != null
                && req.paymentRef() != null
                && PAYMENT_REF.matcher(req.paymentRef()).matches();
        return refOk && req.orderId() != null && req.orderId() > 0 && req.amount() != null && req.amount() > 0;
    }
}
