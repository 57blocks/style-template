package com.example.order.web;

import com.example.order.service.OrderService;
import com.example.order.service.OrderService.OrderDto;
import com.example.order.service.OrderService.OrderNotFoundException;
import com.example.web.CallerInterceptor;
import com.example.web.CallerInterceptor.RequiresRole;
import com.example.web.ErrorBody;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Admin endpoints: every handler needs the admin role. */
@RestController
@RequiresRole(CallerInterceptor.ROLE_ADMIN)
public class AdminOrderController {
    private final OrderService orders;

    public AdminOrderController(OrderService orders) {
        this.orders = orders;
    }

    /** Any caller's order. */
    @GetMapping("/admin/orders/{id}")
    public OrderDto get(@PathVariable("id") long id) {
        return orders.getAny(id);
    }

    @ExceptionHandler(OrderNotFoundException.class)
    @ResponseStatus(HttpStatus.NOT_FOUND)
    public ErrorBody notFound() {
        return new ErrorBody("order not found");
    }
}
