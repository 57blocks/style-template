package com.example.region.web;

import com.example.platform.Paging;
import com.example.platform.Paging.InvalidListQueryException;
import com.example.region.service.RegionService;
import com.example.region.service.RegionService.InvalidRegionException;
import com.example.region.service.RegionService.RegionConflictException;
import com.example.region.service.RegionService.RegionDto;
import com.example.region.service.RegionService.RegionNotFoundException;
import com.example.region.service.RegionService.RegionPage;
import com.example.web.CallerInterceptor;
import com.example.web.CallerInterceptor.RequiresRole;
import com.example.web.ErrorBody;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Region management: the region-admin role, confined to the caller's subtree. */
@RestController
@RequiresRole(CallerInterceptor.ROLE_REGION_ADMIN)
public class RegionController {
    private static final String INVALID_LIST_QUERY = "limit must be between 1 and " + Paging.MAX_PAGE_SIZE
            + "; after, parent, depth, sort and q must be values listRegions accepts";

    /** The PUT body. */
    public record PutRegion(String parent) {}

    private final RegionService regions;

    public RegionController(RegionService regions) {
        this.regions = regions;
    }

    /** GET /admin/regions: the caller's subtree, a page at a time, filtered and sorted by the query. */
    @GetMapping("/admin/regions")
    public RegionPage list(
            @RequestAttribute(CallerInterceptor.REGIONS) List<String> covered,
            @RequestParam(name = "limit", required = false) String limit,
            @RequestParam(name = "after", required = false) String after,
            @RequestParam(name = "parent", required = false) String parent,
            @RequestParam(name = "depth", required = false) String depth,
            @RequestParam(name = "sort", required = false) String sort,
            @RequestParam(name = "q", required = false) String search) {
        return regions.list(
                covered,
                new RegionService.ListQuery(
                        Paging.pageSize(limit),
                        after,
                        parent,
                        depth == null ? null : Paging.parseInt(depth),
                        sort,
                        search));
    }

    @ExceptionHandler(InvalidListQueryException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody invalidListQuery() {
        return new ErrorBody(INVALID_LIST_QUERY);
    }

    /** 201 created, 200 moved or unchanged. */
    @PutMapping("/admin/regions/{code}")
    public ResponseEntity<RegionDto> put(
            @RequestAttribute(CallerInterceptor.REGIONS) List<String> covered,
            @PathVariable("code") String code,
            @RequestBody(required = false) PutRegion body) {
        String parent = body == null ? null : body.parent();
        boolean created = regions.put(covered, code, parent);
        return ResponseEntity.status(created ? HttpStatus.CREATED : HttpStatus.OK)
                .body(new RegionDto(code, parent));
    }

    /** 204, then 404 on a repeat. */
    @DeleteMapping("/admin/regions/{code}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void delete(
            @RequestAttribute(CallerInterceptor.REGIONS) List<String> covered, @PathVariable("code") String code) {
        regions.delete(covered, code);
    }

    @ExceptionHandler(InvalidRegionException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody invalid() {
        return new ErrorBody("invalid region code or parent");
    }

    @ExceptionHandler(RegionNotFoundException.class)
    @ResponseStatus(HttpStatus.NOT_FOUND)
    public ErrorBody notFound() {
        return new ErrorBody("region not found");
    }

    @ExceptionHandler(RegionConflictException.class)
    @ResponseStatus(HttpStatus.CONFLICT)
    public ErrorBody conflict() {
        return new ErrorBody("the region tree doesn't allow this change");
    }
}
