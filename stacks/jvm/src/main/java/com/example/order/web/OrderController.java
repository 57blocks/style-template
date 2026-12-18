package com.example.order.web;

import com.example.order.service.OrderService;
import com.example.order.service.OrderService.CreateOrder;
import com.example.order.service.OrderService.IdempotencyKeyReusedException;
import com.example.order.service.OrderService.InvalidPageException;
import com.example.order.service.OrderService.OrderDto;
import com.example.order.service.OrderService.OrderNotFoundException;
import com.example.order.service.OrderService.OrderPage;
import com.example.web.CallerInterceptor;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Transport layer: depends on services only (BE-001). */
@RestController
public class OrderController {
    /** The public error body: a fixed message, never exception text (BE-005). */
    public record ErrorBody(String error) {}

    private final OrderService orders;

    public OrderController(OrderService orders) {
        this.orders = orders;
    }

    @GetMapping("/orders/{id}")
    public OrderDto get(@RequestAttribute(CallerInterceptor.CALLER) String caller, @PathVariable("id") long id) {
        return orders.get(caller, id);
    }

    @ExceptionHandler(OrderNotFoundException.class)
    @ResponseStatus(HttpStatus.NOT_FOUND)
    public ErrorBody notFound() {
        return new ErrorBody("order not found");
    }

    /**
     * The Idempotency-Key header is required and passed through to the repository, so a retried
     * request returns the first order (BE-010); the same key with another body is 422 (BE-012).
     */
    @PostMapping("/orders")
    public ResponseEntity<?> create(
            @RequestHeader(name = "Idempotency-Key", required = false) String idempotencyKey,
            @RequestAttribute(CallerInterceptor.CALLER) String caller,
            @RequestBody(required = false) CreateOrder req) {
        if (idempotencyKey == null || idempotencyKey.isBlank()) {
            return ResponseEntity.badRequest().body(new ErrorBody("Idempotency-Key header is required"));
        }
        if (req == null || req.customerId() <= 0) {
            return ResponseEntity.badRequest().body(new ErrorBody("body must be {\"customerId\": <positive integer>}"));
        }
        return ResponseEntity.status(HttpStatus.CREATED).body(orders.create(caller, idempotencyKey, req));
    }

    @ExceptionHandler(IdempotencyKeyReusedException.class)
    @ResponseStatus(HttpStatus.UNPROCESSABLE_CONTENT)
    public ErrorBody idempotencyKeyReused() {
        return new ErrorBody("Idempotency-Key was already used with a different request");
    }

    /**
     * GET /orders?limit=&after= (BE-016): limit defaults to DEFAULT_PAGE_SIZE and may not exceed
     * MAX_PAGE_SIZE; after is the previous page's nextAfter.
     */
    @GetMapping("/orders")
    public OrderPage list(
            @RequestAttribute(CallerInterceptor.CALLER) String caller,
            @RequestParam(name = "limit", required = false) String limit,
            @RequestParam(name = "after", required = false) String after) {
        return orders.list(
                caller,
                limit == null ? OrderService.DEFAULT_PAGE_SIZE : parseInt(limit),
                after == null ? 0 : parseLong(after));
    }

    @ExceptionHandler(InvalidPageException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody invalidPage() {
        return new ErrorBody("limit must be between 1 and 100, after must be >= 0");
    }

    private static int parseInt(String v) {
        try {
            return Integer.parseInt(v);
        } catch (NumberFormatException e) {
            throw new InvalidPageException();
        }
    }

    private static long parseLong(String v) {
        try {
            return Long.parseLong(v);
        } catch (NumberFormatException e) {
            throw new InvalidPageException();
        }
    }
}
