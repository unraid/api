import { Args, Mutation, Query, ResolveField, Resolver, Subscription } from '@nestjs/graphql';

import { AuthAction, Resource } from '@unraid/shared/graphql.model.js';
import { PrefixedID } from '@unraid/shared/prefixed-id-scalar.js';
import { UsePermissions } from '@unraid/shared/use-permissions.directive.js';

import { AppError } from '@app/core/errors/app-error.js';
import { createSubscription, PUBSUB_CHANNEL } from '@app/core/pubsub.js';
import {
    Notification,
    NotificationData,
    NotificationFilter,
    NotificationImportance,
    NotificationOverview,
    Notifications,
    NotificationType,
} from '@app/unraid-api/graph/resolvers/notifications/notifications.model.js';
import { NotificationsService } from '@app/unraid-api/graph/resolvers/notifications/notifications.service.js';

@Resolver(() => Notifications)
export class NotificationsResolver {
    constructor(readonly notificationsService: NotificationsService) {}

    private checkBulkMove({ errorOccurred, successes }: { errorOccurred: boolean; successes: number }) {
        if (errorOccurred) {
            throw new AppError(
                `Bulk notification move did not complete. ${successes} notification(s) moved and reconciled. Refresh notifications to see the current state.`,
                500
            );
        }
    }

    /**============================================
     *               Queries
     *=============================================**/

    @Query(() => Notifications, { description: 'Get all notifications' })
    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async notifications(): Promise<Notifications> {
        return {
            id: 'notifications',
        } as Notifications;
    }

    @ResolveField(() => NotificationOverview)
    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async overview(): Promise<NotificationOverview> {
        return this.notificationsService.getOverview();
    }

    @ResolveField(() => [Notification])
    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async list(
        @Args('filter', { type: () => NotificationFilter })
        filters: NotificationFilter
    ): Promise<Notification[]> {
        return await this.notificationsService.getNotifications(filters);
    }

    @ResolveField(() => [Notification], {
        description: 'Deduplicated list of unread warning and alert notifications.',
    })
    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async warningsAndAlerts(): Promise<Notification[]> {
        return this.notificationsService.getWarningsAndAlerts();
    }

    /**============================================
     *               Mutations
     *=============================================**/

    @Mutation(() => Notification, { description: 'Creates a new notification record' })
    @UsePermissions({
        action: AuthAction.CREATE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public createNotification(
        @Args('input', { type: () => NotificationData })
        data: NotificationData
    ): Promise<Notification> {
        return this.notificationsService.createNotification(data);
    }

    @Mutation(() => NotificationOverview)
    @UsePermissions({
        action: AuthAction.DELETE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async deleteNotification(
        @Args('id', { type: () => PrefixedID })
        id: string,
        @Args('type', { type: () => NotificationType })
        type: NotificationType
    ): Promise<NotificationOverview> {
        const { overview } = await this.notificationsService.deleteNotification({ id, type });
        return overview;
    }

    @Mutation(() => NotificationOverview, {
        description: 'Deletes all archived notifications on server.',
    })
    @UsePermissions({
        action: AuthAction.DELETE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async deleteArchivedNotifications(): Promise<NotificationOverview> {
        return this.notificationsService.deleteNotifications(NotificationType.ARCHIVE);
    }

    @Mutation(() => Notification, { description: 'Marks a notification as archived.' })
    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public archiveNotification(
        @Args('id', { type: () => PrefixedID })
        id: string
    ): Promise<Notification> {
        return this.notificationsService.archiveNotification({ id });
    }

    @Mutation(() => NotificationOverview)
    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async archiveNotifications(
        @Args('ids', { type: () => [PrefixedID] })
        ids: string[]
    ): Promise<NotificationOverview> {
        const result = await this.notificationsService.archiveIds(ids);
        this.checkBulkMove(result);
        return this.notificationsService.getOverview();
    }

    @Mutation(() => Notification, {
        nullable: true,
        description:
            'Creates a notification if an equivalent unread notification does not already exist.',
    })
    @UsePermissions({
        action: AuthAction.CREATE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public notifyIfUnique(
        @Args('input', { type: () => NotificationData })
        data: NotificationData
    ): Promise<Notification | null> {
        return this.notificationsService.notifyIfUnique(data);
    }

    @Mutation(() => NotificationOverview)
    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async archiveAll(
        @Args('importance', { type: () => NotificationImportance, nullable: true })
        importance?: NotificationImportance
    ): Promise<NotificationOverview> {
        const result = await this.notificationsService.archiveAll(importance);
        this.checkBulkMove(result);
        return result.overview;
    }

    @Mutation(() => Notification, { description: 'Marks a notification as unread.' })
    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public unreadNotification(
        @Args('id', { type: () => PrefixedID })
        id: string
    ): Promise<Notification> {
        return this.notificationsService.markAsUnread({ id });
    }

    @Mutation(() => NotificationOverview)
    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async unarchiveNotifications(
        @Args('ids', { type: () => [PrefixedID] })
        ids: string[]
    ): Promise<NotificationOverview> {
        const result = await this.notificationsService.unarchiveIds(ids);
        this.checkBulkMove(result);
        return this.notificationsService.getOverview();
    }

    @Mutation(() => NotificationOverview)
    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async unarchiveAll(
        @Args('importance', { type: () => NotificationImportance, nullable: true })
        importance?: NotificationImportance
    ): Promise<NotificationOverview> {
        const result = await this.notificationsService.unarchiveAll(importance);
        this.checkBulkMove(result);
        return result.overview;
    }

    @Mutation(() => NotificationOverview, {
        description: 'Reads each notification to recompute & update the overview.',
    })
    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    public async recalculateOverview(): Promise<NotificationOverview> {
        const { overview, error } = await this.notificationsService.recalculateOverview();
        if (error) {
            throw new AppError('Failed to refresh overview', 500);
        }
        return overview;
    }

    /**============================================
     *               Subscriptions
     *=============================================**/

    @Subscription(() => Notification)
    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    async notificationAdded() {
        return createSubscription(PUBSUB_CHANNEL.NOTIFICATION_ADDED);
    }

    @Subscription(() => NotificationOverview)
    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    async notificationsOverview() {
        return createSubscription(PUBSUB_CHANNEL.NOTIFICATION_OVERVIEW);
    }

    @Subscription(() => [Notification])
    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.NOTIFICATIONS,
    })
    async notificationsWarningsAndAlerts() {
        return createSubscription(PUBSUB_CHANNEL.NOTIFICATION_WARNINGS_AND_ALERTS);
    }
}
