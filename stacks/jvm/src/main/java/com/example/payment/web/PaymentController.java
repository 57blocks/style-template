package com.example.payment.web;

import com.example.payment.service.PaymentService;
import com.example.payment.service.PaymentService.InvalidPaymentException;
import com.example.payment.service.PaymentService.PaymentConflictException;
import com.example.payment.service.PaymentService.PaymentDto;
import com.example.payment.service.PaymentService.PaymentOrderNotFoundException;
import com.example.payment.service.PaymentService.RecordPayment;
import com.example.web.CallerInterceptor.RequiresRole;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** POST /payments: the payment processor reports a payment (BE-019, BE-023). */
@RestController
@RequiresRole(PaymentController.ROLE_PAYMENT_PROCESSOR)
public class PaymentController {
    public static final String ROLE_PAYMENT_PROCESSOR = "payment-processor";

    /** The public error body. */
    public record ErrorBody(String error) {}

    private final PaymentService payments;

    public PaymentController(PaymentService payments) {
        this.payments = payments;
    }

    /** 201 recorded, 200 the same report again (BE-023). */
    @PostMapping("/payments")
    public ResponseEntity<PaymentDto> record(@RequestBody(required = false) RecordPayment body) {
        var r = payments.record(body);
        return ResponseEntity.status(r.created() ? HttpStatus.CREATED : HttpStatus.OK)
                .body(r.payment());
    }

    @ExceptionHandler(InvalidPaymentException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody invalid() {
        return new ErrorBody("invalid paymentRef, orderId or amount");
    }

    @ExceptionHandler(PaymentOrderNotFoundException.class)
    @ResponseStatus(HttpStatus.NOT_FOUND)
    public ErrorBody orderNotFound() {
        return new ErrorBody("order not found");
    }

    @ExceptionHandler(PaymentConflictException.class)
    @ResponseStatus(HttpStatus.CONFLICT)
    public ErrorBody conflict() {
        return new ErrorBody("paymentRef already recorded with another order or amount");
    }
}
