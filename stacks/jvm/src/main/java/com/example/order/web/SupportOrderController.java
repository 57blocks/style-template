package com.example.order.web;

import com.example.order.service.OrderService;
import com.example.order.service.OrderService.OrderDto;
import com.example.order.service.OrderService.OrderNotFoundException;
import com.example.web.CallerInterceptor;
import com.example.web.CallerInterceptor.RequiresRole;
import com.example.web.ErrorBody;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Support endpoints: the support role, and only the regions the agent covers. */
@RestController
@RequiresRole(CallerInterceptor.ROLE_SUPPORT)
public class SupportOrderController {
    private final OrderService orders;

    public SupportOrderController(OrderService orders) {
        this.orders = orders;
    }

    /** An order in the caller's scope; out of scope is 404, like a missing one. */
    @GetMapping("/support/orders/{id}")
    public OrderDto get(
            @RequestAttribute(CallerInterceptor.REGIONS) List<String> regions, @PathVariable("id") long id) {
        return orders.getInRegion(regions, id);
    }

    @ExceptionHandler(OrderNotFoundException.class)
    @ResponseStatus(HttpStatus.NOT_FOUND)
    public ErrorBody notFound() {
        return new ErrorBody("order not found");
    }
}
