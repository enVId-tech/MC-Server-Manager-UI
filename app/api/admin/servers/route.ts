import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/db/dbConnect';
import User, { IUser } from '@/lib/objects/User';
import Server from '@/lib/objects/Server';
import verificationService from '@/lib/server/verify';
import BodyParser from '@/lib/db/bodyParser';
import portainer from '@/lib/server/portainer';
import { deleteServer } from '@/lib/server/deleteServer';
import { getContainerName } from '@/lib/server/containerNames';
import { publicSubdomain } from '@/lib/server/subdomain';
import { addonsOf, applyStagedAddons } from '@/lib/server/addons/manager';
import { listOwnerChoices } from '@/lib/server/existingServers';
import { applyServerRuntimeConfig } from '@/lib/server/serverRuntime';
import { getServerFolderPath } from '@/lib/server/serverPaths';
import { getShareSyncSettings, saveShareSyncSettings, sweepDeletedShareFolders } from '@/lib/server/shareSweep';
import { syncServerFromCompose } from '@/lib/server/composeSync';

// GET - Get all servers for admin management (admin only)
function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function GET(request: NextRequest) {
    await dbConnect();

    try {
        const user: IUser | null = await verificationService.getUserFromToken(request);

        if (!user || !user.isAdmin) {
            return NextResponse.json({ message: 'Administrative privileges required.' }, { status: 403 });
        }

        const { searchParams } = new URL(request.url);
        const page = parseInt(searchParams.get('page') || '1');
        const limit = parseInt(searchParams.get('limit') || '20');
        const sortBy = searchParams.get('sortBy') || 'createdAt';
        const sortOrder = searchParams.get('sortOrder') === 'asc' ? 1 : -1;
        const userEmail = searchParams.get('userEmail');
        const status = searchParams.get('status'); // 'online', 'offline', 'all'
        const serverType = searchParams.get('serverType');
        const search = searchParams.get('search');

        // Build query
        const query: Record<string, unknown> = { kind: { $ne: 'proxy' } };

        if (userEmail) {
            query.email = { $regex: escapeRegExp(userEmail), $options: 'i' };
        }

        if (serverType && serverType !== 'all') {
            query['serverConfig.serverType'] = serverType;
        }

        if (search) {
            const escapedSearch = escapeRegExp(search);
            query.$or = [
                { serverName: { $regex: escapedSearch, $options: 'i' } },
                { subdomainName: { $regex: escapedSearch, $options: 'i' } },
                { uniqueId: { $regex: escapedSearch, $options: 'i' } },
                { email: { $regex: escapedSearch, $options: 'i' } }
            ];
        }

        // Get total count
        const totalServers = await Server.countDocuments(query);

        // Get servers with pagination
        const serversQuery = Server.find(query)
            .sort({ [sortBy]: sortOrder })
            .skip((page - 1) * limit)
            .limit(limit);

        const servers = await serversQuery.exec();

        // Get container status for each server if status filter is specified
        let serversWithStatus = servers;
        
        if (status && status !== 'all') {
            const environments = await portainer.getEnvironments();
            const environmentId = environments[0]?.Id;

            if (environmentId) {
                const containers = await portainer.getContainers(environmentId);
                
                serversWithStatus = servers.filter(server => {
                    const containerName = getContainerName(server);
                    const container = containers.find(c => 
                        c.Names && c.Names.some(name => name.includes(containerName))
                    );
                    
                    const isOnline = container?.State === 'running';
                    
                    if (status === 'online') return isOnline;
                    if (status === 'offline') return !isOnline;
                    return true;
                });
            }
        }

        // Get user information for each server
        const userEmails = [...new Set(serversWithStatus.map(s => s.email))];
        const users = await User.find({ email: { $in: userEmails } }, { 
            email: 1, 
            isActive: 1, 
            maxServers: 1, 
            createdAt: 1 
        });

        const userMap = users.reduce((acc, user) => {
            acc[user.email] = user;
            return acc;
        }, {} as Record<string, typeof users[0]>);

        // Sync each visible server from its Docker Compose file (Compose is source of truth)
        await Promise.all(
            serversWithStatus.map(async (s) => {
                const res = await syncServerFromCompose(s).catch(() => null);
                if (res?.updatedFields.length) {
                    const fresh = await Server.findOne({ _id: s._id });
                    if (fresh) {
                        s.serverConfig = fresh.serverConfig;
                        s.port = fresh.port;
                    }
                }
            })
        );

        // Enrich servers with user data and container status
        const enrichedServers = await Promise.all(
            serversWithStatus.map(async (server) => {
                const user = userMap[server.email];
                
                // Get container status
                let containerStatus = null;
                try {
                    const environments = await portainer.getEnvironments();
                    const environmentId = environments[0]?.Id;
                    
                    if (environmentId) {
                        const containerName = getContainerName(server);
                        const container = await portainer.getContainerByIdentifier(containerName, environmentId);
                        
                        if (container) {
                            containerStatus = {
                                id: container.Id,
                                state: container.State,
                                status: container.Status,
                                image: container.Image,
                                created: container.Created,
                                ports: container.Ports
                            };
                        }
                    }
                } catch (error) {
                    console.warn(`Failed to get container status for ${server.uniqueId}:`, error);
                }

                return {
                    ...server.toObject(),
                    subdomainName: publicSubdomain(server.subdomainName),
                    user: user ? {
                        email: user.email,
                        isActive: user.isActive,
                        maxServers: user.maxServers,
                        createdAt: user.createdAt
                    } : null,
                    containerStatus
                };
            })
        );

        // Get aggregated statistics
        const stats = {
            totalServers: totalServers,
            totalUsers: userEmails.length,
            onlineServers: enrichedServers.filter(s => s.containerStatus?.state === 'running').length,
            offlineServers: enrichedServers.filter(s => s.containerStatus?.state !== 'running').length,
            serverTypes: await Server.aggregate([
                { $group: { _id: '$serverConfig.serverType', count: { $sum: 1 } } },
                { $sort: { count: -1 } }
            ])
        };

        const [owners, shareSettings] = await Promise.all([
            listOwnerChoices(),
            getShareSyncSettings(),
        ]);

        return NextResponse.json({
            success: true,
            servers: enrichedServers,
            pagination: {
                page,
                limit,
                totalServers,
                totalPages: Math.ceil(totalServers / limit),
                hasNext: page * limit < totalServers,
                hasPrev: page > 1
            },
            stats,
            owners,
            shareSettings,
            message: 'Servers retrieved successfully'
        });

    } catch (error) {
        console.error('Error getting servers for admin:', error);
        return NextResponse.json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        }, { status: 500 });
    }
}

// POST - Perform admin actions on servers (admin only)
export async function POST(request: NextRequest) {
    await dbConnect();

    try {
        const adminUser: IUser | null = await verificationService.getUserFromToken(request);

        if (!adminUser || !adminUser.isAdmin) {
            return NextResponse.json({ message: 'Administrative privileges required.' }, { status: 403 });
        }

        const parsedBody = await BodyParser.parseAuto(request);
        const { action, serverIds, newSettings } = parsedBody;

        if (!action) {
            return NextResponse.json({
                success: false,
                error: 'Action is required'
            }, { status: 400 });
        }

        if (action === 'share-settings') {
            const updated = await saveShareSyncSettings({
                shareSweepEnabled: parsedBody.shareSweepEnabled,
                shareSourceOfTruth: parsedBody.shareSourceOfTruth,
            });
            return NextResponse.json({
                success: true,
                shareSettings: updated,
                message: 'Share sweep settings updated.',
            });
        }

        if (action === 'sweep-share') {
            const sweep = await sweepDeletedShareFolders({ force: true });
            const summaryMsg = sweep.skippedReason
                ? sweep.skippedReason
                : sweep.sourceOfTruth === 'share'
                    ? `Swept ${sweep.checked} server folder(s): removed ${sweep.removedServers.length} deleted server(s).`
                    : `Swept ${sweep.checked} server folder(s): restored ${sweep.restoredFolders.length} missing folder(s).`;
            return NextResponse.json({
                success: sweep.errors.length === 0,
                sweep,
                message: summaryMsg,
            });
        }

        const results: Array<{
            serverId: string;
            serverName?: string;
            success: boolean;
            error?: string;
            message?: string;
            details?: string[];
        }> = [];

        if (action === 'bulk-start') {
            // Start multiple servers
            for (const serverId of serverIds || []) {
                try {
                    const server = await Server.findOne({ uniqueId: serverId });
                    if (!server) {
                        results.push({ serverId, success: false, error: 'Server not found' });
                        continue;
                    }

                    const environments = await portainer.getEnvironments();
                    const environmentId = environments[0]?.Id;
                    
                    if (!environmentId) {
                        results.push({ serverId, success: false, error: 'No Portainer environment available' });
                        continue;
                    }

                    const containerName = getContainerName(server);
                    const container = await portainer.getContainerByIdentifier(containerName, environmentId);
                    
                    if (!container) {
                        results.push({ serverId, success: false, error: 'Container not found' });
                        continue;
                    }

                    await applyStagedAddons(server).catch(() => undefined);
                    await portainer.startContainer(container.Id, environmentId);
                    
                    // Update database
                    await Server.updateOne({ uniqueId: serverId }, { $set: { isOnline: true } });
                    
                    results.push({ serverId, success: true, message: 'Server started successfully' });
                } catch (error) {
                    results.push({ 
                        serverId, 
                        success: false, 
                        error: error instanceof Error ? error.message : 'Unknown error' 
                    });
                }
            }

        } else if (action === 'bulk-stop') {
            // Stop multiple servers
            for (const serverId of serverIds || []) {
                try {
                    const server = await Server.findOne({ uniqueId: serverId });
                    if (!server) {
                        results.push({ serverId, success: false, error: 'Server not found' });
                        continue;
                    }

                    const environments = await portainer.getEnvironments();
                    const environmentId = environments[0]?.Id;
                    
                    if (!environmentId) {
                        results.push({ serverId, success: false, error: 'No Portainer environment available' });
                        continue;
                    }

                    const containerName = `mc-${serverId}`;
                    const container = await portainer.getContainerByIdentifier(containerName, environmentId);
                    
                    if (!container) {
                        results.push({ serverId, success: false, error: 'Container not found' });
                        continue;
                    }

                    await portainer.stopContainer(container.Id, environmentId);
                    
                    // Update database
                    await Server.updateOne({ uniqueId: serverId }, { $set: { isOnline: false } });
                    
                    results.push({ serverId, success: true, message: 'Server stopped successfully' });
                } catch (error) {
                    results.push({ 
                        serverId, 
                        success: false, 
                        error: error instanceof Error ? error.message : 'Unknown error' 
                    });
                }
            }

        } else if (action === 'bulk-restart') {
            // Restart multiple servers
            for (const serverId of serverIds || []) {
                try {
                    const server = await Server.findOne({ uniqueId: serverId });
                    if (!server) {
                        results.push({ serverId, success: false, error: 'Server not found' });
                        continue;
                    }

                    const environments = await portainer.getEnvironments();
                    const environmentId = environments[0]?.Id;
                    
                    if (!environmentId) {
                        results.push({ serverId, success: false, error: 'No Portainer environment available' });
                        continue;
                    }

                    const containerName = getContainerName(server);
                    const container = await portainer.getContainerByIdentifier(containerName, environmentId);
                    
                    if (!container) {
                        results.push({ serverId, success: false, error: 'Container not found' });
                        continue;
                    }

                    const hasStaged = addonsOf(server).some(entry => Boolean(entry.staged));
                    if (hasStaged) {
                        if (['running', 'restarting', 'paused'].includes(container.State)) {
                            await portainer.stopContainer(container.Id, environmentId, 20);
                        }
                        await applyStagedAddons(server).catch(() => undefined);
                        await portainer.startContainer(container.Id, environmentId);
                    } else {
                        await portainer.restartContainer(container.Id, environmentId);
                    }
                    
                    // Update database
                    await Server.updateOne({ uniqueId: serverId }, { $set: { isOnline: true } });
                    
                    results.push({ serverId, success: true, message: 'Server restarted successfully' });
                } catch (error) {
                    results.push({ 
                        serverId, 
                        success: false, 
                        error: error instanceof Error ? error.message : 'Unknown error' 
                    });
                }
            }

        } else if (action === 'bulk-delete') {
            // Delete multiple servers
            for (const serverId of serverIds || []) {
                try {
                    const server = await Server.findOne({ uniqueId: serverId });
                    if (!server) {
                        results.push({ serverId, success: false, error: 'Server not found' });
                        continue;
                    }

                    // Use the same cleanup as a user-initiated deletion (containers, stacks, files and database
                    // record). The folder belongs to the server's owner, not to the administrator.
                    const owner = await User.findOne({ email: server.email });
                    const deletion = await deleteServer(
                        serverId,
                        server.toObject(),
                        (owner ?? { email: server.email }) as IUser,
                        'admin-deletion'
                    );

                    if (deletion.success) {
                        results.push({ serverId, success: true, message: 'Server deleted successfully' });
                    } else {
                        results.push({
                            serverId,
                            success: false,
                            error: deletion.error || 'Some cleanup operations failed',
                            details: deletion.details
                        });
                    }
                } catch (error) {
                    results.push({ 
                        serverId, 
                        success: false, 
                        error: error instanceof Error ? error.message : 'Unknown error' 
                    });
                }
            }

        } else if (action === 'update-settings') {
            // Update server owner, runtime configuration (type/version/port), or metadata
            const serverId = serverIds?.[0];
            if (!serverId || !newSettings) {
                return NextResponse.json({
                    success: false,
                    error: 'Server ID and new settings are required for update-settings action'
                }, { status: 400 });
            }

            try {
                const server = await Server.findOne({ uniqueId: serverId });
                if (!server) {
                    return NextResponse.json({
                        success: false,
                        error: 'Server not found'
                    }, { status: 404 });
                }

                const details: string[] = [];
                const updateData: Record<string, unknown> = {};

                if (newSettings.serverName && newSettings.serverName.trim()) {
                    updateData.serverName = newSettings.serverName.trim();
                }

                if (newSettings.subdomainName && newSettings.subdomainName.trim()) {
                    updateData.subdomainName = newSettings.subdomainName.trim();
                }

                const requestedOwner = typeof newSettings.ownerEmail === 'string' ? newSettings.ownerEmail.trim() : '';
                if (requestedOwner && requestedOwner.toLowerCase() !== (server.email ?? '').toLowerCase()) {
                    const targetUser = await User.findOne({ email: requestedOwner });
                    if (!targetUser) {
                        return NextResponse.json({
                            success: false,
                            error: `Owner "${requestedOwner}" was not found.`
                        }, { status: 400 });
                    }
                    // Lock the existing folder path before switching owner so existing files stay bound to the right folder
                    if (!server.folderPath) {
                        updateData.folderPath = getServerFolderPath(server, server.email ?? '');
                    }
                    updateData.email = targetUser.email;
                    details.push(`Switched owner from ${server.email} to ${targetUser.email}.`);
                }

                if (newSettings.serverConfig) {
                    updateData.serverConfig = { ...server.serverConfig, ...newSettings.serverConfig };
                }

                if (Object.keys(updateData).length > 0) {
                    await Server.updateOne({ uniqueId: serverId }, { $set: updateData });
                }

                const nextType = typeof newSettings.serverType === 'string' && newSettings.serverType.trim()
                    ? newSettings.serverType.trim()
                    : undefined;
                const nextVersion = typeof newSettings.version === 'string' && newSettings.version.trim()
                    ? newSettings.version.trim()
                    : undefined;
                const parsedPort = newSettings.port !== undefined && newSettings.port !== null && newSettings.port !== ''
                    ? Number(newSettings.port)
                    : undefined;

                if (parsedPort !== undefined) {
                    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
                        return NextResponse.json({
                            success: false,
                            error: 'Port must be a whole number between 1024 and 65535.'
                        }, { status: 400 });
                    }
                    const conflict = await Server.findOne({ uniqueId: { $ne: serverId }, port: parsedPort });
                    if (conflict) {
                        return NextResponse.json({
                            success: false,
                            error: `Port ${parsedPort} is already in use by "${conflict.serverName}".`
                        }, { status: 409 });
                    }
                }

                const latestServer = (await Server.findOne({ uniqueId: serverId })) ?? server;
                const needsRuntimeUpdate =
                    (nextType && nextType.toLowerCase() !== String(latestServer.serverConfig?.serverType ?? '').toLowerCase())
                    || (nextVersion && nextVersion !== String(latestServer.serverConfig?.version ?? ''))
                    || (parsedPort !== undefined && parsedPort !== latestServer.port);

                let restarted = false;
                if (needsRuntimeUpdate) {
                    const runtimeResult = await applyServerRuntimeConfig(
                        latestServer,
                        { serverType: nextType, version: nextVersion, port: parsedPort },
                        { restartIfRunning: true }
                    );
                    details.push(...runtimeResult.details);
                    restarted = runtimeResult.restarted;
                }

                return NextResponse.json({
                    success: true,
                    message: details.length > 0 ? details[0] : 'Server settings updated successfully',
                    details,
                    restarted,
                    serverId
                });

            } catch (error) {
                return NextResponse.json({
                    success: false,
                    error: error instanceof Error ? error.message : 'Unknown error'
                }, { status: 500 });
            }

        } else {
            return NextResponse.json({
                success: false,
                error: 'Invalid action. Valid actions: bulk-start, bulk-stop, bulk-restart, bulk-delete, update-settings, share-settings, sweep-share'
            }, { status: 400 });
        }

        const successCount = results.filter(r => r.success).length;
        const failureCount = results.filter(r => !r.success).length;

        return NextResponse.json({
            success: failureCount === 0,
            results,
            summary: {
                total: results.length,
                successful: successCount,
                failed: failureCount
            },
            message: `Bulk operation completed: ${successCount} successful, ${failureCount} failed`
        });

    } catch (error) {
        console.error('Error performing admin server action:', error);
        return NextResponse.json({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        }, { status: 500 });
    }
}
