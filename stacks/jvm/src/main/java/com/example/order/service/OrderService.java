package com.example.order.service;

import com.example.order.repository.OrderRepository;
import com.example.order.repository.OrderRepository.IdempotencyConflictException;
import com.example.order.repository.OrderRepository.OrderRow;
import com.example.platform.Paging;
import com.example.platform.Paging.InvalidListQueryException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.List;
import org.springframework.stereotype.Service;

/** Business rules; controllers call services, services call repositories. */
@Service
public class OrderService {
    /** What the API returns; repository rows never leave the service. */
    public record OrderDto(long id, String status) {}

    /** An order item as the API returns it. */
    public record ItemDto(String sku, long quantity) {}

    /** An order with its items as the API returns it. */
    public record OrderListItem(long id, String status, List<ItemDto> items) {}

    /** One page of orders; nextAfter is the cursor of the next page, null on the last. */
    public record OrderPage(List<OrderListItem> items, Long nextAfter) {}

    /** The createOrder request body. */
    public record CreateOrder(long customerId) {
        /** Equal requests have equal fingerprints, whatever their JSON formatting. */
        public String fingerprint() {
            try {
                byte[] sum = MessageDigest.getInstance("SHA-256")
                        .digest(("customer_id=" + customerId).getBytes(StandardCharsets.UTF_8));
                return HexFormat.of().formatHex(sum);
            } catch (NoSuchAlgorithmException e) {
                throw new IllegalStateException("SHA-256 is always available", e);
            }
        }
    }

    /** A createOrder request without an Idempotency-Key. */
    public static final class MissingIdempotencyKeyException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    /** A createOrder request without a body, or with a customerId that isn't positive. */
    public static final class InvalidOrderException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    /** The idempotency key was already used with a different request. */
    public static final class IdempotencyKeyReusedException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public IdempotencyKeyReusedException(String key, Throwable cause) {
            super("idempotency key reused with a different request: " + key, cause);
        }
    }

    /** Thrown when an order does not exist. */
    public static final class OrderNotFoundException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public OrderNotFoundException(long id) {
            super("order " + id);
        }
    }

    private final OrderRepository orders;

    public OrderService(OrderRepository orders) {
        this.orders = orders;
    }

    /**
     * One of caller's orders; another caller's is OrderNotFoundException, the same as a missing
     * one, so ids can't be probed.
     */
    public OrderDto get(String caller, long id) {
        return orders.findById(caller, id).map(OrderService::toDto).orElseThrow(() -> new OrderNotFoundException(id));
    }

    /**
     * Creates an order once per caller and idempotency key. A retry gets the stored order as it is
     * now, which may have moved on from "new".
     */
    public OrderDto create(String caller, String idempotencyKey, CreateOrder req) {
        if (idempotencyKey == null || idempotencyKey.isBlank()) {
            throw new MissingIdempotencyKeyException();
        }
        if (req == null || req.customerId() <= 0) {
            throw new InvalidOrderException();
        }
        try {
            return toDto(orders.create(caller, idempotencyKey, req.fingerprint(), req.customerId()));
        } catch (IdempotencyConflictException e) {
            throw new IdempotencyKeyReusedException(idempotencyKey, e);
        }
    }

    /**
     * One page of orders. The bounds are checked here, not only in the controller, so no caller can
     * ask the repository for the whole table.
     */
    public OrderPage list(String caller, int limit, long after) {
        if (limit < 1 || limit > Paging.MAX_PAGE_SIZE || after < 0) {
            throw new InvalidListQueryException();
        }
        var rows = orders.listWithItems(caller, limit, after);
        var items = rows.stream()
                .map(order -> new OrderListItem(
                        order.id(),
                        order.status(),
                        order.items().stream()
                                .map(item -> new ItemDto(item.sku(), item.quantity()))
                                .toList()))
                .toList();
        Long next = rows.size() == limit ? rows.get(rows.size() - 1).id() : null;
        return new OrderPage(items, next);
    }

    /** Any caller's order, for admins. Not owner-scoped, so its route requires the admin role. */
    public OrderDto getAny(long id) {
        return orders.findAnyById(id).map(OrderService::toDto).orElseThrow(() -> new OrderNotFoundException(id));
    }

    /**
     * An order of a region the agent covers, or of a sub-region of one. A caller without regions
     * sees nothing; out of scope is OrderNotFoundException, like a missing one.
     */
    public OrderDto getInRegion(List<String> regions, long id) {
        if (regions == null || regions.isEmpty()) {
            throw new OrderNotFoundException(id);
        }
        return orders.findInRegion(regions, id)
                .map(OrderService::toDto)
                .orElseThrow(() -> new OrderNotFoundException(id));
    }

    private static OrderDto toDto(OrderRow row) {
        return new OrderDto(row.id(), row.status());
    }
}
