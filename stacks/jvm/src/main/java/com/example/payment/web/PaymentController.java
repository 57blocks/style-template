package com.example.payment.web;

import com.example.payment.service.PaymentService;
import com.example.payment.service.PaymentService.InvalidPaymentException;
import com.example.payment.service.PaymentService.PaymentConflictException;
import com.example.payment.service.PaymentService.PaymentDto;
import com.example.payment.service.PaymentService.PaymentOrderNotFoundException;
import com.example.payment.service.PaymentService.RecordPayment;
import com.example.web.CallerInterceptor;
import com.example.web.CallerInterceptor.RequiresRole;
import com.example.web.ErrorBody;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** POST /payments: the payment processor reports a payment. */
@RestController
@RequiresRole(CallerInterceptor.ROLE_PAYMENT_PROCESSOR)
public class PaymentController {
    private final PaymentService payments;

    public PaymentController(PaymentService payments) {
        this.payments = payments;
    }

    /** 201 recorded, 200 the same report again. */
    @PostMapping("/payments")
    public ResponseEntity<PaymentDto> record(@RequestBody(required = false) RecordPayment body) {
        var recorded = payments.record(body);
        return ResponseEntity.status(recorded.created() ? HttpStatus.CREATED : HttpStatus.OK)
                .body(recorded.payment());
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
