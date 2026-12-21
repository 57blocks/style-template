package com.example.order.web;

import com.example.order.service.OrderService;
import com.example.order.service.OrderService.CreateOrder;
import com.example.order.service.OrderService.IdempotencyKeyReusedException;
import com.example.order.service.OrderService.InvalidOrderException;
import com.example.order.service.OrderService.MissingIdempotencyKeyException;
import com.example.order.service.OrderService.OrderDto;
import com.example.order.service.OrderService.OrderNotFoundException;
import com.example.order.service.OrderService.OrderPage;
import com.example.platform.Paging;
import com.example.platform.Paging.InvalidListQueryException;
import com.example.web.CallerInterceptor;
import com.example.web.ErrorBody;
import org.springframework.http.HttpStatus;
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

/** Transport layer: depends on services only. */
@RestController
public class OrderController {
    private static final String INVALID_PAGE =
            "limit must be between 1 and " + Paging.MAX_PAGE_SIZE + ", after must be >= 0";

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
     * The Idempotency-Key header is passed through to the repository, so a retried request returns
     * the first order; the same key with another body is 422.
     */
    @PostMapping("/orders")
    @ResponseStatus(HttpStatus.CREATED)
    public OrderDto create(
            @RequestHeader(name = "Idempotency-Key", required = false) String idempotencyKey,
            @RequestAttribute(CallerInterceptor.CALLER) String caller,
            @RequestBody(required = false) CreateOrder req) {
        return orders.create(caller, idempotencyKey, req);
    }

    @ExceptionHandler(MissingIdempotencyKeyException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody missingIdempotencyKey() {
        return new ErrorBody("Idempotency-Key header is required");
    }

    @ExceptionHandler(InvalidOrderException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody invalidOrder() {
        return new ErrorBody("body must be {\"customerId\": <positive integer>}");
    }

    @ExceptionHandler(IdempotencyKeyReusedException.class)
    @ResponseStatus(HttpStatus.UNPROCESSABLE_CONTENT)
    public ErrorBody idempotencyKeyReused() {
        return new ErrorBody("Idempotency-Key was already used with a different request");
    }

    /** GET /orders?limit=&after=: after is the previous page's nextAfter. */
    @GetMapping("/orders")
    public OrderPage list(
            @RequestAttribute(CallerInterceptor.CALLER) String caller,
            @RequestParam(name = "limit", required = false) String limit,
            @RequestParam(name = "after", required = false) String after) {
        return orders.list(caller, Paging.pageSize(limit), after == null ? 0 : Paging.parseLong(after));
    }

    @ExceptionHandler(InvalidListQueryException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody invalidPage() {
        return new ErrorBody(INVALID_PAGE);
    }
}
