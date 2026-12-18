package com.example.web;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerInterceptor;

/**
 * Authentication and roles (BE-017, BE-019): registered for every handler (see {@link WebConfig}),
 * so every route refuses an anonymous request with 401 unless it is marked {@link PublicEndpoint},
 * and a caller without a handler's {@link RequiresRole} roles with 403. X-User-Id and X-User-Roles
 * stand in for a real auth scheme.
 */
public final class CallerInterceptor implements HandlerInterceptor {
    /** The request attribute holding the authenticated caller. */
    public static final String CALLER = "caller";

    /**
     * Opts a handler out of authentication. It must also be {@code security: []} with an
     * x-public-reason in contracts/api/openapi.yaml.
     */
    @Retention(RetentionPolicy.RUNTIME)
    @Target({ElementType.METHOD, ElementType.TYPE})
    public @interface PublicEndpoint {}

    /**
     * The roles a handler (or every handler of a controller) requires (BE-019); the spec lists the
     * same roles in its x-roles. A signed-in caller without them gets 403.
     */
    @Retention(RetentionPolicy.RUNTIME)
    @Target({ElementType.METHOD, ElementType.TYPE})
    public @interface RequiresRole {
        String[] value();
    }

    /** May read any caller's orders. */
    public static final String ROLE_ADMIN = "admin";

    /** May read the orders of their own region (BE-020). */
    public static final String ROLE_SUPPORT = "support";

    /** The request attribute holding the regions the caller covers (empty if none). */
    public static final String REGIONS = "regions";

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler)
            throws IOException {
        if (handler instanceof HandlerMethod method
                && (method.hasMethodAnnotation(PublicEndpoint.class)
                        || method.getBeanType().isAnnotationPresent(PublicEndpoint.class))) {
            return true;
        }
        String caller = request.getHeader("X-User-Id");
        if (caller == null || caller.isBlank()) {
            response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
            response.setContentType("application/json");
            response.getWriter().write("{\"error\":\"unauthenticated\"}");
            return false;
        }
        request.setAttribute(CALLER, caller);
        String regions = request.getHeader("X-User-Region");
        request.setAttribute(
                REGIONS,
                java.util.Arrays.stream((regions == null ? "" : regions).split(","))
                        .map(String::trim)
                        .filter(r -> !r.isEmpty())
                        .toList());
        if (handler instanceof HandlerMethod method && !hasRequiredRoles(method, request.getHeader("X-User-Roles"))) {
            response.setStatus(HttpServletResponse.SC_FORBIDDEN);
            response.setContentType("application/json");
            response.getWriter().write("{\"error\":\"forbidden\"}");
            return false;
        }
        return true;
    }

    private static boolean hasRequiredRoles(HandlerMethod method, String header) {
        RequiresRole required = method.getMethodAnnotation(RequiresRole.class);
        if (required == null) {
            required = method.getBeanType().getAnnotation(RequiresRole.class);
        }
        if (required == null) {
            return true;
        }
        java.util.Set<String> held = java.util.Arrays.stream((header == null ? "" : header).split(","))
                .map(String::trim)
                .collect(java.util.stream.Collectors.toSet());
        return held.containsAll(java.util.List.of(required.value()));
    }
}
